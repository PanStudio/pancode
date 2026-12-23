// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The mark as engraved enamel: four facets and the sign between them, each a stack of thin plates. createEnamel(canvas) draws any
// set of plates with one light, their shadows on each other and, tinted by the enamel, on the page behind. research-home.js opens
// the mark with it, research-covers.js sets the covers. The outlines are the numbers of assets/brand/pancode-mark.svg.
import { clamp, FACETS, mix } from "./docs-scene.js";

const TAU = Math.PI * 2;
export const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
export const norm = (a) => a.map((x) => x / (Math.hypot(...a) || 1));
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
	dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// Outlines on the mark's 64 unit grid. The sign is what the four facets leave free.
const arc = (cx, cy, a0, a1, n) =>
	Array.from({ length: n + 1 }, (_, i) => {
		const a = ((a0 + ((a1 - a0) * i) / n) * Math.PI) / 180;
		return [cx + 14 * Math.cos(a), cy + 14 * Math.sin(a)];
	});
const flip = (poly) => poly.map(([x, y]) => [64 - x, y]).reverse(),
	left = [...arc(18, 46, 90, 180, 18), ...arc(18, 18, 180, 211.35, 8).slice(0, -1), [6.04, 10.72], [30.45, 60]],
	arm = [[6.04, 10.72], ...arc(18, 18, 211.35, 233.4, 6).slice(1, -1), [9.66, 6.76]];
const OUTLINES = {
	memory: [left],
	scheduling: [flip(left)],
	drivers: [
		[
			[9.66, 6.76],
			...arc(18, 18, 233.4, 270, 10).slice(1),
			...arc(46, 18, 270, 306.6, 10).slice(0, -1),
			[54.34, 6.76],
			[46.55, 22.5],
			[17.45, 22.5],
		],
	],
	accounting: [
		[
			[19.93, 27.5],
			[44.07, 27.5],
			[32, 51.87],
		],
	],
	// Two halves that meet on the middle line, so neither has a hole.
	protection: [[...arm, [17.45, 22.5], [32, 22.5], [32, 27.5], [19.93, 27.5], [32, 51.87], [32, 60], [30.45, 60]]],
};
OUTLINES.protection.push(flip(OUTLINES.protection[0]));

const facet = (name) => ({ g: FACETS[name].g, c: FACETS[name].c.map(hex) });
// The five parts, each with the subsystem it stands for: outline, colours, engraving and centre.
export const PARTS = {
	memory: { ...facet("left"), cut: 1, at: [17, 40] },
	drivers: { ...facet("top"), cut: 0, at: [32, 13.5] },
	protection: { g: [12, 6, 46, 60], c: [hex("#ebeff2"), hex("#a0a9ae")], cut: 3, at: [32, 28] },
	accounting: { ...facet("point"), cut: 4, at: [32, 35.6] },
	scheduling: { ...facet("right"), cut: 2, at: [47, 40] },
};
export const TOPICS = Object.keys(PARTS);

const area = (p) =>
	p.reduce((s, a, i) => {
		const b = p[(i + 1) % p.length];
		return s + a[0] * b[1] - a[1] * b[0];
	}, 0);
const ears = (poly) => {
	const p = area(poly) < 0 ? [...poly].reverse() : poly,
		left = p.map((_, i) => i),
		out = [],
		side = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
	while (left.length > 3) {
		const at = left.findIndex((_, k) => {
			const [a, b, c] = [-1, 0, 1].map((d) => p[left[(k + d + left.length) % left.length]]);
			return (
				side(a, b, c) > 1e-9 &&
				left.every((i) => {
					const q = p[i];
					return q === a || q === b || q === c || !(side(a, b, q) >= 0 && side(b, c, q) >= 0 && side(c, a, q) >= 0);
				})
			);
		});
		const k = Math.max(0, at);
		out.push(...[-1, 0, 1].map((d) => p[left[(k + d + left.length) % left.length]]));
		left.splice(k, 1);
	}
	return [...out, ...left.map((i) => p[i])];
};
// Front, back and rims of one part around its own centre; z runs from 0 at the front to -1 at the back.
const solid = (name) => {
	const [cx, cy] = PARTS[name].at,
		d = [],
		put = ([x, y], z, n) => d.push(x - cx, cy - y, z, ...n, x, y);
	for (const raw of OUTLINES[name]) {
		const poly = area(raw) < 0 ? [...raw].reverse() : raw,
			tris = ears(poly);
		for (let i = 0; i < tris.length; i += 3) {
			for (const k of [0, 2, 1]) put(tris[i + k], 0, [0, 0, 1]);
			for (const k of [0, 1, 2]) put(tris[i + k], -1, [0, 0, -1]);
		}
		poly.forEach((a, i) => {
			const b = poly[(i + 1) % poly.length];
			if (a[0] === 32 && b[0] === 32) return;
			const n = norm([b[1] - a[1], b[0] - a[0], 0]);
			for (const [p, z] of [
				[a, 0],
				[b, -1],
				[a, -1],
				[a, 0],
				[b, 0],
				[b, -1],
			])
				put(p, z, n);
		});
	}
	return new Float32Array(d);
};

const HEAD = "#version 300 es\nprecision highp float; precision highp int; precision highp sampler2DShadow;\n";
// Distances to the mark's own edges, and the five engravings: routes that meet, growth rings, staggered lanes, walls inside walls, a tally of small squares.
const ENGRAVE = `
uniform int part, cut; uniform vec4 tune;
float box(vec2 p){ vec2 q=abs(p-32.)-14.; return length(max(q,0.))+min(max(q.x,q.y),0.)-14.; }
float inside(vec2 p){ const vec2 n=vec2(.8961,-.4439); float a=dot(p-vec2(6.04,10.72),n), b=dot(vec2(64.-p.x,p.y)-vec2(6.04,10.72),n), k=box(p);
	if(part==0) return -max(k,a); if(part==4) return -max(k,b);
	if(part==1) return -max(k,max(max(5.-a,5.-b),p.y-22.5)); if(part==3) return -max(max(5.-a,5.-b),27.5-p.y);
	return -max(max(k,max(-a,-b)),min(min(a,b)-5.,abs(p.y-25.)-2.5)); }
vec2 phase(vec2 p){ vec2 c=tune.xy; float f=tune.z, r=length(p-c);
	if(cut==0) return vec2(atan(p.y-c.y,p.x-c.x)/6.2831853*floor(f*60.)+.55*sin(r*.42),0.);
	if(cut==1) return vec2((r+.9*sin(atan(p.y-c.y,p.x-c.x)*5.+r*.12)*smoothstep(0.,14.,r))*f,0.);
	if(cut==2) return vec2((p.y+abs(fract(p.x/7.+.5)-.5)*5.6)*f,0.);
	if(cut==3) return vec2(inside(p)*f*1.4,0.);
	float a=atan(p.y-c.y,p.x-c.x)/6.2831853*floor(f*42.), l=log(max(r,.5))*f*6.5; return vec2(a+l,a-l); }
`;
const FRAME = `uniform mat4 vp, sun; uniform vec3 eye, L; uniform float night; uniform sampler2DShadow dark;
float lit(vec3 w, float soft){ vec4 q=sun*vec4(w,1.); vec3 s=q.xyz*.5+.5; if(any(lessThan(s,vec3(0.)))||any(greaterThan(s,vec3(1.)))) return 1.; float k=0., a=fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))))*6.283;
	for(int i=0;i<7;i++){ float t=float(i)*2.39996+a, r=sqrt((float(i)+.5)/7.)*soft; k+=texture(dark,vec3(s.xy+vec2(cos(t),sin(t))*r,s.z-.0012)); } return k/7.; }
`;
const SH = {
	depth: [
		"layout(location=0) in vec3 p; uniform mat4 m, sun; uniform float t; void main(){ gl_Position=sun*m*vec4(p.xy,p.z*t,1.); }",
		"uniform vec3 ca, cb; out vec4 o; void main(){ o=vec4((ca+cb)*.5,1.); }",
	],
	// The shadow on the page and the colour the enamel throws into it: soft, so it is drawn at a quarter of the size.
	thrown: [
		"layout(location=0) in vec3 p; uniform mat4 vp; uniform float z; out vec3 w; void main(){ w=vec3(p.xy*900.,z); gl_Position=vp*vec4(w,1.); }",
		`uniform mat4 sun; uniform sampler2D tint; uniform float soft; in vec3 w; out vec4 o;
		void main(){ vec2 s=(sun*vec4(w,1.)).xy*.5+.5; o=vec4(0.); if(any(lessThan(s,vec2(-soft)))||any(greaterThan(s,vec2(1.+soft)))) return; for(int i=0;i<24;i++){ float t=float(i)*2.39996, r=sqrt((float(i)+.5)/24.)*soft; vec2 q=s+vec2(cos(t),sin(t))*r; if(q==clamp(q,0.,1.)) o+=textureLod(tint,q,3.); } o/=24.; }`,
	],
	wall: [
		"layout(location=0) in vec3 p; uniform mat4 vp; uniform float z; out vec3 w; void main(){ w=vec3(p.xy*900.,z); gl_Position=vp*vec4(w,1.); gl_Position.z=gl_Position.w*.99999; }",
		`${FRAME} uniform vec4 ground; uniform vec3 ground2; uniform sampler2D veil; uniform float shade; uniform vec2 foot; uniform vec2 res; ${ENGRAVE} in vec3 w; out vec4 o;
		void main(){ vec4 q4=texture(veil,gl_FragCoord.xy/res); float s=q4.a; vec3 hue=q4.rgb/max(s,1e-3); if(ground.a<.5){ float k=s*shade*smoothstep(foot.x,foot.y,gl_FragCoord.y)*smoothstep(0.,res.x*.05,min(gl_FragCoord.x,res.x-gl_FragCoord.x)); o=vec4(night>.5 ? hue*k*.11 : hue*hue*.62*k,k); return; }
		vec2 uv=vec2(w.x,-w.y)*tune.w+32.; vec2 q=phase(uv); float e=.02; vec2 g=vec2(phase(uv+vec2(e,0.)).x-q.x,phase(uv+vec2(0.,e)).x-q.x); g=(fract(g+.5)-.5)/e; float len=length(g), px=length(fwidth(uv))*len*.7, vis=smoothstep(.55,.2,px); vec2 dir=g/max(len,1e-4);
		vec3 N=normalize(vec3(-vec2(dir.x,-dir.y)*cos(q.x*6.2831853)*.5*vis,1.)), V=normalize(eye-w), H=normalize(L+V), T=vec3(-dir.y,-dir.x,0.); float th=dot(T,H), sheen=pow(max(0.,1.-th*th),90.);
		vec2 v=gl_FragCoord.xy/res; vec3 c=mix(ground.rgb,ground2,smoothstep(.1,1.1,v.y*.65+v.x*.45)); float d=dot(N,L)-L.z;
		c*=1.+d*(night>.5?.55:.16); c+=sheen*(night>.5?.055:.05)*(night>.5?ground.rgb*3.+.1:vec3(1.)); o=vec4(night>.5 ? c*(1.-s*shade)+hue*s*.07 : mix(c,c*hue*.62,s*shade),1.); }`,
	],
	plate: [
		"layout(location=0) in vec3 p; layout(location=1) in vec3 n; layout(location=2) in vec2 uv; uniform mat4 vp, m; uniform float t; out vec3 w, N; out vec2 g; out float z; void main(){ g=uv; z=-p.z; vec4 q=m*vec4(p.xy,p.z*t,1.); w=q.xyz; N=mat3(m)*n; gl_Position=vp*q; }",
		`${FRAME} ${ENGRAVE} uniform mat4 m; uniform vec4 grad; uniform vec3 ca, cb; uniform float flat1, hot, deep; in vec3 w, N; in vec2 g; in float z; out vec4 o;
		void main(){ vec2 gd=grad.zw-grad.xy; vec3 c=mix(ca,cb,clamp(dot(g-grad.xy,gd)/dot(gd,gd),0.,1.)); vec3 n=normalize(N), V=normalize(eye-w), H=normalize(L+V); bool front=z<.001&&gl_FrontFacing, rim=z>.001&&z<.999; float sh=lit(w+n*.06,.0035), nl=max(dot(n,L),0.);
		if(!front){ vec3 a=pow(c,vec3(1.25))*(rim ? .34+.62*nl*sh+.2*max(n.y,0.) : .2); if(night<.5&&rim) a=mix(a,c*(.62+.4*nl*sh),.55); a+=c*hot*.15; a+=c*smoothstep(.25,.0,z)*(rim?.35:0.); o=vec4(mix(a,c,flat1),1.); return; }
		vec2 q=phase(g); float e=.02; vec2 d1=vec2(phase(g+vec2(e,0.)).x-q.x,phase(g+vec2(0.,e)).x-q.x); d1=(fract(d1+.5)-.5)/e; float len=length(d1), px=length(fwidth(g))*.7, vis=smoothstep(.62,.22,len*px); vec2 dir=d1/max(len,1e-4); float ph=q.x*6.2831853, up=sin(ph), sl=cos(ph); vec2 slope=dir*sl;
		if(cut==4){ vec2 d2=vec2(phase(g+vec2(e,0.)).y-q.y,phase(g+vec2(0.,e)).y-q.y); d2=(fract(d2+.5)-.5)/e; float l2=length(d2), p2=q.y*6.2831853; vec2 e2=d2/max(l2,1e-4); slope=dir*sl*sin(p2)+e2*cos(p2)*up; up*=sin(p2); }
		float edge=inside(g); vis*=smoothstep(.0,.55,edge-.35); mat3 R=mat3(m); vec3 S=R*vec3(slope.x,-slope.y,0.), T=normalize(R*vec3(-dir.y,-dir.x,0.)), B=normalize(n-S*.62*vis);
		float th=dot(T,H), fan=pow(max(0.,1.-th*th),46.), wide=pow(max(0.,1.-th*th),7.), bl=max(dot(B,L),0.), gl=pow(max(dot(B,H),0.),38.);
		vec3 r=reflect(-V,n); float fr=.04+.96*pow(1.-max(dot(n,V),0.),5.), sky=smoothstep(-.2,.9,r.y+r.x*-.25), bar=smoothstep(.20,.03,abs(fract(r.x*.8+r.y*.55+.18)-.5));
		vec3 glass=pow(c,vec3(1.32-.42*up*vis)), a=glass*((night>.5?.46:.70)+(night>.5?.60:.46)*mix(1.,sh,.92)*bl);
		a+=(c*.75+.25)*(fan*.34+wide*.10)*mix(.25,1.,sh)*(night>.5?1.:.85); a+=gl*.28*sh*vis*(c*.4+.6); a+=(sky*.5+bar*.35)*fr*vec3(.95,.98,1.)+bar*.035*sh;
		a+=(c*.6+.4)*smoothstep(.42,.12,edge)*(.18+.5*sh*max(dot(n,L),0.)); a*=1.-deep; a+=c*hot*.14; o=vec4(mix(a,c,flat1),1.); }`,
	],
};
const mul = (a, b) => {
	const o = new Float32Array(16);
	for (let c = 0; c < 4; c++)
		for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
	return o;
};
// Turn by yaw, pitch and roll, grow, then move: world units are the units of the mark's grid, y up, the front of the closed mark at z = 0.
export const place = ([x, y, z], yaw = 0, pitch = 0, roll = 0, s = 1) => {
	const [cy, sy, cp, sp, cr, sr] = [yaw, pitch, roll].flatMap((a) => [Math.cos(a), Math.sin(a)]);
	const X = [cy * cr + sy * sp * sr, cp * sr, -sy * cr + cy * sp * sr],
		Y = [-cy * sr + sy * sp * cr, cp * cr, sy * sr + cy * sp * cr],
		Z = [sy * cp, -sp, cy * cp];
	return new Float32Array([...X.map((v) => v * s), 0, ...Y.map((v) => v * s), 0, ...Z.map((v) => v * s), 0, x, y, z, 1]);
};
export const inside = (m, [x, y, z]) => [0, 1, 2].map((r) => m[r] * x + m[r + 4] * y + m[r + 8] * z + m[r + 12]);
export const chain = mul;

const EYE = 150;
export function createEnamel(canvas, { alpha = true, keep = false, map: MAP = 1024 } = {}) {
	const gl = canvas.getContext("webgl2", {
		antialias: true,
		alpha,
		premultipliedAlpha: true,
		preserveDrawingBuffer: keep,
		powerPreference: "low-power",
	});
	if (!gl) return null;
	const P = {};
	for (const [name, src] of Object.entries(SH)) {
		const p = gl.createProgram();
		src.forEach((s, i) => {
			const o = gl.createShader(i ? gl.FRAGMENT_SHADER : gl.VERTEX_SHADER);
			gl.shaderSource(o, HEAD + s);
			gl.compileShader(o);
			if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(`${name}: ${gl.getShaderInfoLog(o)}`);
			gl.attachShader(p, o);
		});
		gl.linkProgram(p);
		if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
		const u = {};
		for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
			const a = gl.getActiveUniform(p, i).name;
			u[a] = gl.getUniformLocation(p, a);
		}
		P[name] = { p, u };
	}
	const mesh = (data, spec) => {
		const v = gl.createVertexArray();
		gl.bindVertexArray(v);
		gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
		gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
		const st = spec.reduce((s, n) => s + n, 0);
		let o = 0;
		spec.forEach((n, i) => {
			gl.enableVertexAttribArray(i);
			gl.vertexAttribPointer(i, n, gl.FLOAT, false, st * 4, o * 4);
			o += n;
		});
		return { v, n: data.length / st };
	};
	const solids = Object.fromEntries(TOPICS.map((t) => [t, mesh(solid(t), [3, 3, 2])])),
		wall = mesh(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0]), [3]);
	const tex = gl.createTexture(),
		fb = gl.createFramebuffer();
	gl.bindTexture(gl.TEXTURE_2D, tex);
	gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, MAP, MAP);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
	gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
	gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, tex, 0);
	const tint = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, tint);
	gl.texStorage2D(gl.TEXTURE_2D, 5, gl.RGBA8, MAP, MAP);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
	gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tint, 0);
	const cast = gl.createTexture(),
		quarter = gl.createFramebuffer();
	gl.bindFramebuffer(gl.FRAMEBUFFER, null);

	let W = 1,
		H = 1,
		qw = 1,
		qh = 1;
	let fence = null;
	return {
		// Whether a frame has been drawn to the end, not only asked for.
		ready() {
			return fence !== null && gl.getSyncParameter(fence, gl.SYNC_STATUS) === gl.SIGNALED;
		},
		size(w, h, dpr) {
			W = w;
			H = h;
			canvas.width = Math.round(w * dpr);
			canvas.height = Math.round(h * dpr);
			qw = Math.ceil(canvas.width / 4);
			qh = Math.ceil(canvas.height / 4);
			gl.activeTexture(gl.TEXTURE0);
			gl.bindTexture(gl.TEXTURE_2D, cast);
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, qw, qh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
			for (const [k, v] of [
				[gl.TEXTURE_MIN_FILTER, gl.LINEAR],
				[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
				[gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
			])
				gl.texParameteri(gl.TEXTURE_2D, k, v);
			gl.bindFramebuffer(gl.FRAMEBUFFER, quarter);
			gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, cast, 0);
			gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		},
		// lens: { u: pixels per grid unit at z = 0, x, y: where the middle of the mark lands }. light: where the light stands.
		// wall: { z, shade, soft } for shadows alone on the page behind, plus { ground, ground2, cut, tune } for an engraved ground.
		// plates: { part, m, t, flat, hot, deep, cut, tune, c }. Returns a function from world points to pixels.
		draw({ lens, light, wall: back, plates, night, reach = 64, aim = [0, 0, 0] }) {
			const f = lens.u * EYE,
				near = 20,
				far = 900,
				vp = new Float32Array(16),
				l = norm(light);
			vp[0] = (2 * f) / W;
			vp[5] = (2 * f) / H;
			vp[8] = 1 - (2 * lens.x) / W;
			vp[9] = (2 * lens.y) / H - 1;
			vp[10] = -(far + near) / (far - near);
			vp[11] = -1;
			vp[14] = -vp[10] * EYE - (2 * far * near) / (far - near);
			vp[12] = -vp[8] * EYE;
			vp[13] = -vp[9] * EYE;
			vp[15] = EYE;
			const x = norm(cross([0, 1, 0], l)),
				y = cross(l, x),
				d = reach * 2.2,
				sun = new Float32Array([
					x[0] / reach,
					y[0] / reach,
					-l[0] / d,
					0,
					x[1] / reach,
					y[1] / reach,
					-l[1] / d,
					0,
					x[2] / reach,
					y[2] / reach,
					-l[2] / d,
					0,
					-dot(x, aim) / reach,
					-dot(y, aim) / reach,
					dot(l, aim) / d,
					1,
				]);
			const use = (name) => {
				const { p, u } = P[name];
				gl.useProgram(p);
				gl.uniformMatrix4fv(u.sun, false, sun);
				if (u.vp) gl.uniformMatrix4fv(u.vp, false, vp);
				if (u.eye) gl.uniform3f(u.eye, 0, 0, EYE);
				if (u.L) gl.uniform3fv(u.L, l);
				if (u.night) gl.uniform1f(u.night, night ? 1 : 0);
				return u;
			};
			gl.bindVertexArray(null);
			for (const t of [gl.TEXTURE1, gl.TEXTURE0]) {
				gl.activeTexture(t);
				gl.bindTexture(gl.TEXTURE_2D, null);
			}
			gl.enable(gl.DEPTH_TEST);
			gl.disable(gl.BLEND);
			gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
			gl.viewport(0, 0, MAP, MAP);
			gl.clearColor(0, 0, 0, 0);
			gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
			gl.enable(gl.CULL_FACE);
			gl.enable(gl.POLYGON_OFFSET_FILL);
			gl.polygonOffset(1.5, 2);
			let u = use("depth");
			for (const s of plates) {
				gl.uniformMatrix4fv(u.m, false, s.m);
				gl.uniform1f(u.t, s.t);
				const [ca, cb] = s.c ?? PARTS[s.part].c;
				gl.uniform3f(u.ca, ...ca);
				gl.uniform3f(u.cb, ...cb);
				gl.bindVertexArray(solids[s.part].v);
				gl.drawArrays(gl.TRIANGLES, 0, solids[s.part].n);
			}
			gl.disable(gl.POLYGON_OFFSET_FILL);
			gl.disable(gl.DEPTH_TEST);
			gl.bindTexture(gl.TEXTURE_2D, tint);
			gl.generateMipmap(gl.TEXTURE_2D);
			gl.bindFramebuffer(gl.FRAMEBUFFER, quarter);
			gl.viewport(0, 0, qw, qh);
			u = use("thrown");
			gl.uniform1i(u.tint, 0);
			gl.uniform1f(u.z, back.z);
			gl.uniform1f(u.soft, back.soft);
			gl.bindVertexArray(wall.v);
			gl.drawArrays(gl.TRIANGLES, 0, 6);
			gl.enable(gl.DEPTH_TEST);
			gl.bindFramebuffer(gl.FRAMEBUFFER, null);
			gl.viewport(0, 0, canvas.width, canvas.height);
			gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
			gl.activeTexture(gl.TEXTURE1);
			gl.bindTexture(gl.TEXTURE_2D, cast);
			gl.activeTexture(gl.TEXTURE0);
			gl.bindTexture(gl.TEXTURE_2D, tex);
			u = use("plate");
			gl.uniform1i(u.dark, 0);
			// Nearest first, so what they hide costs nothing; the page behind comes last for the same reason.
			for (const s of [...plates].sort((a, b) => b.m[14] - a.m[14])) {
				const q = PARTS[s.part],
					[ca, cb] = s.c ?? q.c;
				gl.uniformMatrix4fv(u.m, false, s.m);
				gl.uniform1f(u.t, s.t);
				gl.uniform1i(u.part, TOPICS.indexOf(s.part));
				gl.uniform1i(u.cut, s.cut ?? q.cut);
				gl.uniform4f(u.tune, ...(s.tune ?? [32, 32, 1, 1]));
				gl.uniform4f(u.grad, ...q.g);
				gl.uniform3f(u.ca, ...ca);
				gl.uniform3f(u.cb, ...cb);
				gl.uniform1f(u.flat1, s.flat ?? 0);
				gl.uniform1f(u.hot, s.hot ?? 0);
				gl.uniform1f(u.deep, s.deep ?? 0);
				gl.bindVertexArray(solids[s.part].v);
				gl.drawArrays(gl.TRIANGLES, 0, solids[s.part].n);
			}
			u = use("wall");
			gl.uniform1i(u.veil, 1);
			gl.uniform1f(u.z, back.z);
			gl.uniform1f(u.shade, back.shade);
			// Shadows on the page fade out below the mark, always at the same distance from it.
			const low = (units) => ((H - lens.y - units * lens.u) * canvas.height) / H;
			gl.uniform2f(u.foot, low(44), low(22));
			gl.uniform4f(u.ground, ...(back.ground ?? [0, 0, 0]), back.ground ? 1 : 0);
			gl.uniform3f(u.ground2, ...(back.ground2 ?? [0, 0, 0]));
			gl.uniform1i(u.cut, back.cut ?? 1);
			gl.uniform1i(u.part, back.part ?? 2);
			gl.uniform4f(u.tune, ...(back.tune ?? [32, 32, 1, 1]));
			gl.uniform2f(u.res, canvas.width, canvas.height);
			gl.bindVertexArray(wall.v);
			gl.drawArrays(gl.TRIANGLES, 0, 6);
			gl.bindVertexArray(null);
			if (!fence) {
				fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
				gl.flush();
			}
			return ([X, Y, Z]) => {
				const k = f / (EYE - Z);
				return [lens.x + X * k, lens.y - Y * k];
			};
		},
	};
}
// The outlines of one part as pixels, for a pointer over it.
export const outline = (part, m, pixel) =>
	OUTLINES[part].map((poly) =>
		poly.map(([x, y]) => pixel(inside(m, [x - PARTS[part].at[0], PARTS[part].at[1] - y, 0]))),
	);
export { clamp, mix, TAU };

// The mark coming apart: where each part goes, how it turns, and its engraving (centre, lines per unit, scale).
const POSE = {
	memory: { by: [-15, -5, 8], turn: [0.2, 0.05, 0.05], tune: [4, 64, 1.15, 1] },
	drivers: { by: [1, 15, 4], turn: [0.05, -0.2, -0.03], tune: [32, 44, 3.4, 1] },
	protection: { by: [0, 1, -12], turn: [0, 0, 0], tune: [32, 32, 1.35, 1] },
	accounting: { by: [1, -5, 27], turn: [0.12, 0.02, 0.05], tune: [32, 52, 1.7, 1] },
	scheduling: { by: [15, -5, 8], turn: [-0.14, 0.05, -0.05], tune: [32, 32, 1.05, 1] },
};
const PLATES = 7,
	SHUT = 1.15,
	ease = (x) => x * x * (3 - 2 * x),
	spring = (t) => (t <= 0 ? 0 : 1 - Math.exp(-4.6 * t) * (Math.cos(4.4 * t) + 0.75 * Math.sin(4.4 * t)));
// t: seconds since the scene took over from the still picture of the open mark. It closes, stands whole for a moment, and opens. past: how far the page has moved on, 0 to 1. at: the pointer, -1 to 1 each way.
// hot: how much each part is pointed at. sign: the metal of the sign; closed, it takes the colour of the paper and is the gap again.
export function openMark({ t: since = 60, past = 0, at = { x: 0, y: 0 }, hot = {}, sway = 0, sign, paper }) {
	const t = since - SHUT,
		shut = (k = 0) => 1 - ease(clamp((since - 0.1 - k * 0.03) / 0.7)),
		open = t < 0 ? shut() : spring(t - 0.2),
		flat = t < 0 ? ease(clamp((since - 0.55) / 0.35)) : 1 - clamp((t - 0.1) / 0.7),
		body = place(
			[0, 0, 0],
			(-0.44 + at.x * 0.2 - past * 0.3 + Math.sin(t * 0.42) * 0.045 * sway) * open,
			(0.27 + at.y * 0.12 + past * 0.3 + Math.sin(t * 0.31 + 1) * 0.03 * sway) * open,
			0.05 * open,
		),
		plates = [],
		fronts = [];
	TOPICS.forEach((part, k) => {
		const { by, turn, tune } = POSE[part],
			h = hot[part] ?? 0,
			o = t < 0 ? shut(k) : spring(t - 0.2 - k * 0.06),
			wide = o * (1 + h * 0.12),
			[ax, ay] = PARTS[part].at,
			gap = mix(0.86, 2 + h * 2.1 + past * 3.6 + Math.sin(t * 0.6 + k * 1.3) * 0.16 * sway, clamp(o, 0, 1.2)),
			seat = chain(
				body,
				place(
					[
						ax - 32 + by[0] * wide * (1 - past * 0.25),
						32 - ay + by[1] * wide * (1 + past * 0.35),
						by[2] * o * (1 + past * 0.5) + h * 9 * o,
					],
					turn[0] * o + h * 0.2,
					turn[1] * o - h * 0.12,
					turn[2] * o,
				),
			),
			c = part === "protection" ? sign.map((x) => x.map((v, i) => mix(v, paper[i], flat))) : undefined;
		for (let i = 0; i < PLATES; i++)
			plates.push({ part, m: chain(seat, place([0, 0, -i * gap])), t: 0.8, tune, flat, hot: h, c });
		fronts.push({ part, m: chain(seat, place([0, 0, 0])) });
	});
	return { plates, fronts, open };
}
