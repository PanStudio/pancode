// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The mark as a place. Its four facets are blocks, the channel between them is water.
// Raw WebGL2, no library. Bounced light comes from light.webp, baked by tools/bake.c.
import { context, programs } from "./gl.js?v=a58351db83";

const D = Math.PI / 180;
const SUNS = [
	[222, 40],
	[240, 28],
	[257, 15],
	[272, 5],
];
export const HEIGHTS = [13, 17, 13, 25];
const GRADS = [
	[6, 8, 26, 58, "0becbb", "08d4a7"],
	[12, 6, 52, 22, "07e4b4", "28c6da"],
	[58, 8, 38, 58, "28c6da", "4aa8ff"],
	[32, 26, 32, 56, "ffa24d", "f2b106"],
];
// The other machines: the same four blocks, far out on the water, there from nightfall on.
const FAR = [
	[-190, 175],
	[60, 250],
	[-260, 40],
	[-104, -300],
	[84, -330],
];
const hex = (h) => [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);

// Outlines in the svg's path order, in mark units.
function outline(b) {
	const o = [];
	const pt = (x, y) => o.push([x - 32, y - 32]);
	const arc = (cx, cy, x0, y0, x1, y1) => {
		const a0 = Math.atan2(y0 - cy, x0 - cx);
		let a1 = Math.atan2(y1 - cy, x1 - cx);
		if (a1 < a0) a1 += 2 * Math.PI;
		for (let i = 0; i <= 24; i++) {
			const a = a0 + ((a1 - a0) * i) / 24;
			pt(cx + 14 * Math.cos(a), cy + 14 * Math.sin(a));
		}
	};
	if (b === 0) {
		pt(6.04, 10.72);
		pt(30.45, 60);
		arc(18, 46, 18, 60, 4, 46);
		arc(18, 18, 4, 18, 6.04, 10.72);
	}
	if (b === 1) {
		arc(46, 18, 46, 4, 54.34, 6.76);
		pt(46.55, 22.5);
		pt(17.45, 22.5);
		arc(18, 18, 9.66, 6.76, 18, 4);
	}
	if (b === 2) {
		pt(33.55, 60);
		arc(46, 18, 57.96, 10.72, 60, 18);
		arc(46, 46, 60, 46, 46, 60);
	}
	if (b === 3) {
		pt(19.93, 27.5);
		pt(44.07, 27.5);
		pt(32, 51.87);
	}
	return o;
}
function planes() {
	const out = [];
	const line = (x0, y0, x1, y1, ix, iy) => {
		let a = y1 - y0,
			b = x0 - x1;
		const l = Math.hypot(a, b);
		a /= l;
		b /= l;
		let c = a * (x0 - 32) + b * (y0 - 32);
		if (a * (ix - 32) + b * (iy - 32) > c) {
			a = -a;
			b = -b;
			c = -c;
		}
		out.push(a, b, c);
	};
	line(6.04, 10.72, 30.45, 60, 8, 50);
	line(9.66, 6.76, 17.45, 22.5, 32, 10);
	line(54.34, 6.76, 46.55, 22.5, 32, 10);
	line(17.45, 22.5, 46.55, 22.5, 32, 10);
	line(33.55, 60, 57.96, 10.72, 56, 50);
	line(19.93, 27.5, 44.07, 27.5, 32, 35);
	line(44.07, 27.5, 32, 51.87, 32, 35);
	line(32, 51.87, 19.93, 27.5, 32, 35);
	return new Float32Array(out);
}
export const OUTLINES = [0, 1, 2, 3].map(outline);
// `from[b]` is the first vertex of block b. Every triangle turns the same way seen from outside.
function blocksMesh() {
	const v = [],
		from = [0];
	for (let b = 0; b < 4; b++) {
		const o = OUTLINES[b],
			n = o.length,
			H = HEIGHTS[b];
		const len = o.map((p, i) => Math.hypot(o[(i + 1) % n][0] - p[0], o[(i + 1) % n][1] - p[1]));
		const L = len.reduce((a, c) => a + c, 0);
		const mx = o.reduce((a, p) => a + p[0], 0) / n,
			mz = o.reduce((a, p) => a + p[1], 0) / n;
		const face = o.map((p, i) => {
			const q = o[(i + 1) % n];
			let nx = q[1] - p[1],
				nz = p[0] - q[0];
			const l = Math.hypot(nx, nz) || 1;
			nx /= l;
			nz /= l;
			return nx * (p[0] - mx) + nz * (p[1] - mz) < 0 ? [-nx, -nz] : [nx, nz];
		});
		let s = 0;
		for (let i = 0; i < n; i++) {
			const p = o[i],
				q = o[(i + 1) % n];
			if (len[i] < 1e-3) continue;
			// Smooth across neighbours that turn by less than 12 degrees, which is only ever a rounded corner.
			const join = (k, m) => {
				const a = face[k],
					c = face[(m + n) % n];
				if (len[(m + n) % n] < 1e-3 || a[0] * c[0] + a[1] * c[1] < 0.978) return a;
				const x = a[0] + c[0],
					z = a[1] + c[1],
					l = Math.hypot(x, z);
				return [x / l, z / l];
			};
			const n0 = join(i, i - 1),
				n1 = join(i, i + 1),
				s0 = s / L,
				s1 = (s + len[i]) / L;
			s += len[i];
			const A = [p[0], 0, p[1], n0[0], 0, n0[1], b, s0, 0],
				B = [q[0], 0, q[1], n1[0], 0, n1[1], b, s1, 0];
			const C = [q[0], H, q[1], n1[0], 0, n1[1], b, s1, 1],
				E = [p[0], H, p[1], n0[0], 0, n0[1], b, s0, 1];
			const [M, P, Q] = [[mx, mz], p, q].map(([x, z]) => [x, H, z, 0, 1, 0, b, 0, 2]);
			if (face[i][0] * (p[1] - q[1]) + face[i][1] * (q[0] - p[0]) > 0)
				v.push(...A, ...B, ...C, ...A, ...C, ...E, ...M, ...P, ...Q);
			else v.push(...A, ...C, ...B, ...A, ...E, ...C, ...M, ...Q, ...P);
		}
		from.push(v.length / 9);
	}
	return { data: new Float32Array(v), from };
}

// A screen set into a wall: bottom left corner, direction along the wall, outward normal, size, picture.
const wall = (x0, y0, x1, y1, from, h, w, ratio, tex, out, own) => {
	const l = Math.hypot(x1 - x0, y1 - y0),
		u = [(x1 - x0) / l, 0, (y1 - y0) / l];
	let n = [-u[2], 0, u[0]];
	if (n[0] * out[0] + n[2] * out[1] < 0) n = n.map((c) => -c);
	// Facing the wall, the picture has to read left to right.
	if (u[0] * n[2] - u[2] * n[0] < 0) return wall(x1, y1, x0, y0, l - from - w, h, w, ratio, tex, out, own);
	return { o: [x0 - 32 + u[0] * from, h, y0 - 32 + u[2] * from], u, n, w, h: w * ratio, tex, own };
};
export const R = 1000 / 1680,
	V = 588 / 1408;
const F = 1160 / 1680,
	T = 1060 / 940;
export const FRONT = [18, 60, 30.45, 60],
	FRONT2 = [33.55, 60, 46, 60],
	WEST = [4, 18, 4, 46],
	NORTH = [46, 4, 18, 4],
	EAST = [60, 46, 60, 18];
const TOWER_W = [19.93, 27.5, 32, 51.87],
	TOWER_N = [44.07, 27.5, 19.93, 27.5],
	TOWER_E = [32, 51.87, 44.07, 27.5];
const OUT_ = new Map([
	[FRONT, [0, 1, 0]],
	[FRONT2, [0, 1, 2]],
	[TOWER_W, [-1, 0.4, 3]],
	[TOWER_N, [0, -1, 3]],
	[TOWER_E, [1, 0.4, 3]],
	[WEST, [-1, 0, 0]],
	[NORTH, [0, -1, 1]],
	[EAST, [1, 0, 2]],
]);
export const on = (w, stop, from, h, width, ratio, tex) => {
	const [x, y, own] = OUT_.get(w);
	return { ...wall(...w, from, h, width, ratio, tex, [x, y], own), stop };
};
// Which wall each stop is about. Headings are painted on the same wall.
export const WALL_OF = Object.fromEntries(
	Object.entries({
		ask: FRONT,
		steer: FRONT2,
		switch: TOWER_W,
		routes: TOWER_W,
		checks: TOWER_N,
		arena: TOWER_E,
		memory: WEST,
		ssh: NORTH,
		climb: EAST,
		resume: EAST,
	}).map(([k, w]) => {
		const s = on(w, k, 0, 0, 1, 1, "");
		return [k, { p: s.o, n: s.n }];
	}),
);
export const screensFor = (tall) =>
	tall
		? [
				{ ...on(TOWER_E, "hero", 1.1, 13.55, 25, V, "verify"), from: -90 }, // a finished fix in the opening
				on(FRONT, "ask", 3.45, 2.3, 5.9, T, "ask-t"),
				on(FRONT2, "steer", 3.2, 2.3, 5.9, T, "steer-t"),
				on(TOWER_W, "switch", 17.35, 15.2, 5.9, T, "switch-t"),
				on(TOWER_W, "routes", 3.95, 15.2, 5.9, T, "routes-t"),
				on(TOWER_N, "checks", 9.12, 17.75, 5.9, T, "checks-t"),
				{ ...on(TOWER_E, "arena", 16.45, 15.2, 5.9, T, "arena-t"), to: -90 }, // and an arena from then on
				on(WEST, "memory", 11.05, 2.3, 5.9, T, "memory-t"),
				on(EAST, "climb", 17.55, 2.3, 5.9, T, "climb-t"),
				on(EAST, "resume", 4.55, 2.3, 5.9, T, "resume-t"),
				wall(...TOWER_W, 9, 2, 5.9, T, "steer-t", [-1, 0.4], 3),
				wall(6.04, 10.72, 30.45, 60, 34, 2.4, 5.6, T, "limits-t", [1, -0.4], 0),
			]
		: [
				{ ...on(TOWER_E, "hero", 1.1, 13.55, 25, V, "verify"), from: -90 }, // a finished fix in the opening
				on(FRONT, "ask", 0.75, 3.1, 11, R, "ask"),
				on(FRONT2, "steer", 0.8, 3.1, 11, R, "steer"),
				on(TOWER_W, "switch", 15, 15.65, 10.6, R, "switch"),
				on(TOWER_W, "routes", 1.6, 17.95, 10.6, R, "routes"),
				on(TOWER_N, "checks", 1.2, 17.75, 11.3, R, "checks"),
				{ ...on(TOWER_E, "arena", 12, 14.5, 13.4, F, "arena"), to: -90 },
				on(WEST, "memory", 1.6, 1.75, 13.4, R, "memory"),
				on(EAST, "climb", 15, 5.85, 11, R, "climb"),
				on(EAST, "resume", 2, 3.1, 11, R, "resume"),
				wall(...TOWER_W, 8, 2.2, 13.4, R, "steer", [-1, 0.4], 3),
				wall(6.04, 10.72, 30.45, 60, 27, 2.6, 13.5, R, "limits", [1, -0.4], 0),
				wall(33.55, 60, 57.96, 10.72, 14, 2.6, 13.5, R, "routes", [-1, -0.4], 2),
			];

const srgbToLin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const WALLS = GRADS.map((g) => hex(g[4]).map((c, i) => (srgbToLin(c) + srgbToLin(hex(g[5])[i])) * 0.4 + 0.03));

const HEAD = `#version 300 es
precision highp float; precision highp sampler2D;
uniform vec3 uEye, uSun, uSunCol, uZen, uHor, uGlow; uniform vec4 uBounce; uniform float uNight, uMoon, uT, uSky; uniform vec2 uRes; uniform float uFlat;
uniform vec3 uPl[8];uniform float uMirror; uniform sampler2D uLight; // uMirror: -1 in the reflection, which leaves out what is too fine for it
const float H[4]=float[4](13.,17.,13.,25.); const int B0[5]=int[5](0,1,4,5,8);const float GAIN[5]=float[5](.8976,.4086,.4138,.3514,.3011);
vec3 lin(vec3 c){return mix(c/12.92,pow((c+.055)/1.055,vec3(2.4)),step(.04045,c));}
vec3 srgb(vec3 c){c=clamp(c,0.,1.);return mix(c*12.92,1.055*pow(c,vec3(1./2.4))-.055,step(.0031308,c));}
float hash(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
float noise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),f.x),f.y);}
void clip(vec3 pl,vec2 o,vec2 d,inout float t0,inout float t1){float den=dot(pl.xy,d),num=pl.z-dot(pl.xy,o);
 if(abs(den)<1e-6){if(num<0.)t1=-1e5;}else if(den<0.)t0=max(t0,num/den);else t1=min(t1,num/den);}
// How much of the sun a point sees. One exact ray against the four prisms, which share the rounded square as their outline; the edge softens with distance from what casts it.
void slab(vec2 o,vec2 d,vec2 h,inout float a,inout float z){vec2 m=1./(d+vec2(lessThan(abs(d),vec2(1e-5)))*1e-5),t=-o*m,k=abs(m)*h,n=t-k,f=t+k;float x=max(n.x,n.y),y=min(f.x,f.y);if(x<y){a=min(a,x);z=max(z,y);}}
void disc(vec2 o,vec2 d,float A,inout float a,inout float z){float b=dot(o,d),q=b*b-A*(dot(o,o)-196.);if(q>0.){q=sqrt(q);a=min(a,(-b-q)/A);z=max(z,(q-b)/A);}}
float sunlit(vec3 p,int own){if(uSunCol.x<.004)return 0.;vec2 o=p.xz,d=uSun.xz;float r0=1e5,r1=-1e5,vis=1.,A=dot(d,d);
 slab(o,d,vec2(28,14),r0,r1);slab(o,d,vec2(14,28),r0,r1);disc(o-14.,d,A,r0,r1);disc(o+14.,d,A,r0,r1);disc(o-vec2(14,-14),d,A,r0,r1);disc(o-vec2(-14,14),d,A,r0,r1);
 if(r1<max(r0,0.))return 1.;
 for(int b=0;b<4;b++){if(b==own)continue;float t0=r0,t1=r1;for(int i=B0[b];i<B0[b+1];i++)clip(uPl[i],o,d,t0,t1);
  t0=max(t0,.03);if(t1<0.)continue;float w=.012*t0+.015;
  float side=smoothstep(-w,w,t1-t0),top=smoothstep(-w,w,(H[b]-p.y)-t0*uSun.y);vis=min(vis,1.-side*top);}
 return vis;}
float ripple(vec2 p){float w=noise(p*.55+vec2(uT*.22,uT*.13));float c=1.-abs(noise(p*1.5+w*1.4+uT*.12)*2.-1.),e=1.-abs(noise(p*2.3-w*1.7-uT*.09+7.)*2.-1.);return pow(c,5.)*.7+pow(e,6.)*.6;}
vec3 bounce(vec2 uv){ // uv in the first layer of the atlas, in texels
 vec3 s=vec3(0);for(int k=0;k<5;k++){vec3 w=k==0?vec3(uSky):uSunCol*uBounce[max(k-1,0)];if(w.x<=0.)continue;vec3 c=textureLod(uLight,(uv+vec2(0,256*k))/vec2(768,1280),0.).rgb;c*=c*GAIN[k];s+=c*w;}return s;}
vec3 sky(vec3 d){float t=pow(max(d.y,0.),.55);vec3 c=mix(uHor,uZen,t);float a=max(dot(normalize(vec3(d.x,0,d.z)),normalize(vec3(uSun.x,0,uSun.z))),0.);
 return c+uGlow*pow(a,4.)*exp(-max(d.y,0.)*5.);}
const vec3 LAMP=vec3(1.,.47,.12);
vec3 tone(vec3 c){c*=1.02;return c/(1.+max(c-.75,0.)*.55);}
vec4 done(vec3 c){return vec4(srgb(tone(c))+(hash(gl_FragCoord.xy+fract(uT)*61.)-.5)/160.,1);}
`;
const VS_BLOCK = `#version 300 es
layout(location=0)in vec3 p;layout(location=1)in vec3 n;layout(location=2)in vec3 l;uniform mat4 uVP;uniform float uMirror,uFlat;out vec3 vP,vN,vL;
void main(){vP=p;vN=n;vL=l;float h=l.x<.5||(l.x>1.5&&l.x<2.5)?13.:l.x<1.5?17.:25.;gl_Position=uVP*vec4(p.x,p.y*uMirror*mix(1.,13./h,uFlat),p.z,1);}`;
const FS_BLOCK =
	HEAD +
	`in vec3 vP,vN,vL;out vec4 o;uniform vec4 uG[4];uniform vec3 uC0[4],uC1[4];
// Lit windows, by night only: rows of small panes round the corners of the outer wall, where nothing is written.
vec3 panes(int b,float px){vec2 c=abs(vP.xz)-14.;if(min(c.x,c.y)<0.)return vec3(0);float u=14.*atan(c.y,c.x);if(b==2&&vP.z>0.&&u>15.4)return vec3(0); // the text beside "Open a worker" runs onto this corner
 vec2 g=vec2(u/2.2,(vP.y-1.7)/2.35),i=floor(g),f=abs(fract(g)-.5)*vec2(2.2,2.35);if(i.y<0.||(i.y+1.)*2.35+1.7>H[b])return vec3(0);
 vec2 k=i+vec2(b*7,b*13)+(sign(vP.xz)+1.)*31.;float h=hash(k),on=step(.42,h)*(.55+.45*smoothstep(-.1,.1,sin(uT*.13*(.4+h)+h*40.)+.72));
 vec2 e=smoothstep(vec2(px*.7),-vec2(px*.7),f-vec2(.36,.62));
 vec2 a=1.-f*f/vec2(1.21,1.381); // the glow is gone before its cell ends
 return (e.x*e.y*(1.05-.5*smoothstep(-.6,.6,fract(g.y)-.5))+.12*exp(-dot(f,f)*1.1)*a.x*a.y)*on*mix(LAMP,vec3(.95,.72,.42),hash(k+3.)*.7);}
void main(){int b=int(vL.x+.5);vec4 g=uG[b];vec2 q=g.zw-g.xy;float t=clamp(dot(vP.xz+32.-g.xy,q)/dot(q,q),0.,1.);
 vec3 flat_=mix(uC0[b],uC1[b],t);if(uFlat>=1.){o=vec4(vL.z>1.5?flat_:srgb(uZen),1);return;}vec3 al=lin(flat_)*.80+.03;vec3 n=normalize(vN);bool roof=vL.z>1.5;
 vec2 st=roof?vP.xz:vec2(abs(n.x)>.7?vP.z:vP.x,vP.y);float px=length(fwidth(st));
 // Stucco: a soft unevenness from trowelling, and grain that fades before it can shimmer.
 float broad=noise(st*.35)*.6+noise(st*1.3)*.4,fine=noise(st*14.);al*=1.+(broad-.5)*.10+(fine-.5)*.12*smoothstep(.12,.01,px);
 vec3 irr;if(roof)irr=vec3(.97,.95,.92)*uSky;else irr=bounce(vec2(clamp(vL.y*512.,.5,511.5),float(b*48)+.5+clamp(vL.z,0.,1.)*47.));
 vec3 nn=n;if(!roof){float e=.08,k=.05*smoothstep(.12,.01,px)*(uMirror<0.?0.:1.)*smoothstep(.02,.3,dot(n,uSun));if(k>0.)nn=normalize(n+k*vec3((noise(st*5.+vec2(e,0))-noise(st*5.))/e*(-n.z),(noise(st*5.+vec2(0,e))-noise(st*5.))/e,0));}
 float c=max(dot(nn,uSun),0.)*step(0.,dot(n,uSun));if(c>0.){irr+=uSunCol*c*sunlit(vP+n*.02,b);
  // The sun again, thrown up off the water: a moving net of light that is strongest near the waterline.
  if(!roof&&uMirror>0.&&uSun.y>.05){vec3 w=vec3(vP.x+uSun.x*vP.y/uSun.y,0,vP.z+uSun.z*vP.y/uSun.y);irr+=uSunCol*c*ripple(w.xz)*(.42-.24*uMoon)*smoothstep(.05,.45,uSun.y)*exp(-vP.y*.16)*sunlit(w,-1);}}
 vec3 night=lin(flat_)*(.05+.28*exp(-vP.y*.32)*(.6+.4*noise(vP.xz*.2+uT*.15)))*vec3(1.1,.8,.6)+al*vec3(.02,.03,.045);
 vec3 col=al*mix(irr,vec3(.05,.10,.20)*(1.-uNight)*1.6,uNight)+(roof?lin(flat_)*(.42-.24*uMoon):night*(1.-.35*uMoon))*uNight;
 if(uMoon>0.)col+=(al*irr+(roof?vec3(0):panes(b,px)))*uMoon;
 vec3 d=vP-uEye;float f=1.-exp(-max(length(d)-40.,0.)/900.);col=mix(col,uHor,f*(1.-uFlat));
 o=done(col);o.rgb=mix(o.rgb,roof?flat_:srgb(uZen),uFlat);}`;
const VS_SCREEN = `#version 300 es
layout(location=0)in vec2 q;uniform vec3 uO,uU,uN;uniform vec2 uS;uniform mat4 uVP;uniform float uMirror;out vec3 vP;out vec2 vQ;
void main(){vQ=q*uS;vec3 p=uO+uU*vQ.x+vec3(0,vQ.y,0)+uN*.012;vP=p;gl_Position=uVP*vec4(p.x,p.y*uMirror,p.z,1);}`;
const FS_SCREEN =
	HEAD +
	`in vec3 vP;in vec2 vQ;out vec4 o;uniform vec3 uO,uU,uN;uniform vec2 uS;uniform sampler2D uTex;uniform vec3 uWall;uniform int uOwn;
void main(){vec3 d=normalize(vP-uEye);const float DP=.55,M=.0;vec3 l=vec3(dot(d,uU),d.y,-dot(d,uN));
 // The recess has no geometry: walk the view ray to its back plane, and to its sides when it misses.
 float t=DP/max(l.z,1e-3);vec2 b=vQ+l.xy*t;vec3 col;float soft=uMirror<0.?26.:1.;vec2 ddx=dFdx(vQ)/uS*soft,ddy=dFdy(vQ)/uS*soft;
 vec3 hp;vec3 nn;bool back=all(greaterThan(b,vec2(M)))&&all(lessThan(b,uS-M));
 vec3 irr=vec3(.42,.42,.42)*uSky;
 if(back){vec2 uv=b/uS;hp=vec3(b,DP);nn=uN;
  vec3 pic=lin(textureGrad(uTex,vec2(uv.x,1.-uv.y),ddx,-ddy).rgb);
  col=pic*mix(1.02,1.25,uNight);
  float c=max(dot(uN,uSun),0.);col+=.004*irr;
  if(c>0.){vec3 s=vec3(dot(uSun,uU),uSun.y,dot(uSun,uN));vec2 e=b+s.xy*(DP/s.z);vec2 m=min(e,uS-e);float in_=smoothstep(-.03,.03,min(m.x,m.y));
   col+=uSunCol*c*in_*.010*sunlit(vP+uN*.02,uOwn);}
  vec3 r=reflect(d,uN);col+=sky(r)*.007*(1.-uNight);
 }else{vec2 tt=vec2(l.x>0.?(uS.x-vQ.x)/l.x:-vQ.x/l.x,l.y>0.?(uS.y-vQ.y)/l.y:-vQ.y/l.y);float k=min(tt.x,tt.y);vec3 h=vec3(vQ+l.xy*k,l.z*k);
  bool side=tt.x<tt.y;vec3 n=side?uU*-sign(l.x):vec3(0,-sign(l.y),0);
  float c=max(dot(n,uSun),0.);vec3 s=vec3(dot(uSun,uU),uSun.y,dot(uSun,uN));float lit=0.;
  if(c>0.&&s.z>0.){vec2 e=h.xy+s.xy*(h.z/s.z);vec2 m=min(e,uS-e);lit=smoothstep(-.03,.03,min(m.x,m.y))*sunlit(vP+uN*.02,uOwn);}
  col=uWall*(irr*(1.-.6*h.z/DP)*(1.-uNight)+uSunCol*c*lit*(1.-uNight)+vec3(.03+.16*uMoon)*(h.z/DP));}
 o=done(col);}`;
const VS_WATER = `#version 300 es
layout(location=0)in vec2 q;uniform mat4 uVP;out vec3 vP;void main(){vP=vec3(q.x*2400.,0,q.y*2400.);gl_Position=uVP*vec4(vP,1);}`;
const FS_WATER =
	HEAD +
	`in vec3 vP;out vec4 o;uniform sampler2D uRefl;
void main(){if(uFlat>=1.){o=vec4(srgb(uZen),1);return;}vec3 d=vP-uEye;float L=length(d);d/=L;float far=1./(1.+L*L/2600.);
 vec2 p=vP.xz;float t=uT;vec2 e=vec2(.06,0);
 float fw=max(length(dFdx(p)),length(dFdy(p)));vec3 oc=vec3(1.15,.42,.12)*smoothstep(vec3(.75),vec3(.12),fw*vec3(.5,1.4,3.3));
 #define W(Q) ((oc.x>0.?noise((Q)*.5+vec2(t*.22,t*.13))*oc.x:0.)+(oc.y>0.?noise((Q)*1.4-vec2(t*.31,-t*.18))*oc.y:0.)+(oc.z>0.?noise((Q)*3.3+vec2(-t*.4,t*.5))*oc.z:0.))
 vec2 g=vec2(0);if(oc.x>0.){float w=W(p);g=vec2(W(p+e.xy)-w,W(p+e.yx)-w)/e.x;}
 vec3 n=normalize(vec3(-g.x*.030,1,-g.y*.030));
 vec2 uv=gl_FragCoord.xy/uRes;vec2 off=vec2(g.x*.012,g.y*.034)*clamp(16./L,.16,1.);
 vec4 r=texture(uRefl,clamp(uv+off*(1.-uFlat),.001,.999));
 vec3 rd=reflect(d,n);rd.y=abs(rd.y);vec3 refl=mix(sky(rd),lin(r.rgb),r.a);
 float F=.05+.95*pow(1.-max(dot(-d,n),0.),4.2);
 vec2 fp=p+d.xz/max(-d.y,.12)*.5;vec2 gm=vec2(512.)+clamp((fp+48.)/96.,.004,.996)*256.;gm.y-=512.;
 float edge=smoothstep(40.,48.,max(abs(fp.x),abs(fp.y)));
 vec3 irr=vec3(.92,.92,.90)*uSky;if(edge<1.)irr=mix(bounce(gm),irr,edge);float s=sunlit(vec3(p.x,0,p.y),-1);
 float ca=0.;if(s>0.){ca=1.-abs(noise(p*1.7+g*.3+t*.12)*2.-1.);ca=pow(ca,4.)*far*.8;}irr+=uSunCol*max(uSun.y,0.)*s*(.8+.7*ca);
 vec3 body=vec3(.50,.53,.48)*irr*vec3(.60,.96,.93);
 vec3 day=mix(body,refl,F);
 vec3 nite=uZen+refl*F*.9*(1.-uFlat);
 if(uMoon>0.)nite+=(body*vec3(.10,.17,.2)+uSunCol*pow(max(dot(rd,uSun),0.),60.)*pow(noise(p*vec2(2.6,3.4)+g*.6+t*.3),5.)*3.5*far*s)*uMoon*(1.-uFlat);
 vec3 c=mix(day,nite,uNight);float f=1.-exp(-max(L-60.,0.)/420.);c=mix(c,sky(vec3(d.x,0,d.z)),f*(1.-uFlat));
 o=done(c);if(uFlat>0.)o.rgb=mix(o.rgb,srgb(uZen),uFlat);}`;
const VS_SKY = `#version 300 es
layout(location=0)in vec2 q;uniform mat4 uInv;out vec3 vD;void main(){vec2 c=q*2.-1.;vec4 a=uInv*vec4(c,1,1);vD=a.xyz/a.w;gl_Position=vec4(c,1,1);}`;
const FS_SKY =
	HEAD +
	`in vec3 vD;out vec4 o;// Stars, one to a cell of the dome and a pixel or so wide.
float stars(vec3 d){if(d.y<.02)return 0.;vec2 p=d.xz/(d.y+.45)*46.,i=floor(p),f=fract(p)-.5;float h=hash(i);if(h<.9)return 0.;
 vec2 at=vec2(hash(i+7.),hash(i+19.))*.7-.35;float w=length(fwidth(p));return smoothstep(w*1.3,w*.3,length(f-at))*(h-.9)*10.*smoothstep(.02,.3,d.y);}
void main(){vec3 d=normalize(vD-uEye);d.y=abs(d.y);vec3 c=sky(d);if(uMoon>0.)c+=vec3(.5,.62,.7)*stars(d)*uMoon*.5;o=done(c);}`;

const VS_TEXT = `#version 300 es
layout(location=0)in vec2 q;uniform mat4 uVP;uniform vec3 uC[4];uniform float uMirror;out vec2 vQ;
void main(){vQ=q;vec3 p=mix(mix(uC[0],uC[1],q.x),mix(uC[2],uC[3],q.x),q.y);gl_Position=uVP*vec4(p.x,p.y*uMirror,p.z,1);}`;
const FS_TEXT = `#version 300 es
precision highp float;in vec2 vQ;out vec4 o;uniform sampler2D uTex;uniform vec4 uInk;void main(){float a=texture(uTex,vQ).a*uInk.a;o=vec4(uInk.rgb*a,a);}`;
// Jobs: small copies of the mark's point, afloat.
const VS_JOB = `#version 300 es
layout(location=0)in vec3 p;layout(location=1)in vec3 n;layout(location=2)in vec4 i;layout(location=3)in vec4 k;uniform mat4 uVP;uniform float uMirror;out vec3 vP,vN,vC;
void main(){float c=cos(i.z),s=sin(i.z);mat3 R=mat3(c,0,-s,0,1,0,s,0,c);vec3 w=R*(p*i.w)+vec3(i.x,0,i.y);vP=w;vN=R*n;vC=k.rgb;gl_Position=uVP*vec4(w.x,w.y*uMirror,w.z,1);}`;
const FS_JOB =
	HEAD +
	`in vec3 vP,vN,vC;out vec4 o;void main(){vec3 n=normalize(vN),al=lin(vC);if(dot(n,uEye-vP)<0.)n=-n;float c=max(dot(n,uSun),0.);
 vec3 day=al*(vec3(.75)*uSky+uSunCol*c*sunlit(vP+n*.02,-1)),nite=al*(n.y>.5?1.15:.75);o=done(mix(day,nite,uNight));o.rgb=mix(o.rgb,n.y>.5?vC:vC*.7,uFlat);}`;
const VS_GLOW = `#version 300 es
layout(location=0)in vec2 q;layout(location=2)in vec4 i;layout(location=3)in vec4 k;uniform mat4 uVP;out vec2 vQ;out vec3 vC;out float vM;
void main(){vQ=q;vM=k.a;float s=i.w*.5;vC=k.rgb*s;vec2 r=q*s*9.;float c=cos(i.z),d=sin(i.z);gl_Position=uVP*vec4(i.x+c*r.x+d*r.y,.03,i.y-d*r.x+c*r.y,1);}`;
const FS_GLOW = `#version 300 es
precision highp float;in vec2 vQ;in vec3 vC;in float vM;out vec4 o;uniform float uPower;void main(){float r=length(vQ);float g=pow(max(1.-r,0.),2.6);
 float x=-vQ.x,y=abs(vQ.y),k=(y-x*.34)/(.012+x*.03);float wake=exp(-k*k)*smoothstep(0.,.08,x)*pow(max(1.-x,0.),1.5)*vM;
 o=vec4(vC*g*uPower+vec3(.34,.33,.30)*wake*(1.-uPower),0);}`;

const mul = (a, b) => {
	const o = new Float32Array(16);
	for (let c = 0; c < 4; c++)
		for (let r = 0; r < 4; r++)
			o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
	return o;
};
function invert(m) {
	const a = Array.from({ length: 4 }, (_, r) => [
		m[r],
		m[4 + r],
		m[8 + r],
		m[12 + r],
		+(r === 0),
		+(r === 1),
		+(r === 2),
		+(r === 3),
	]);
	for (let i = 0; i < 4; i++) {
		let p = i;
		for (let r = i; r < 4; r++) if (Math.abs(a[r][i]) > Math.abs(a[p][i])) p = r;
		[a[i], a[p]] = [a[p], a[i]];
		const k = a[i][i];
		for (let c = 0; c < 8; c++) a[i][c] /= k;
		for (let r = 0; r < 4; r++)
			if (r !== i) {
				const f = a[r][i];
				for (let c = 0; c < 8; c++) a[r][c] -= f * a[i][c];
			}
	}
	const o = new Float32Array(16);
	for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) o[c * 4 + r] = a[r][4 + c];
	return o;
}

// Camera: a target, the compass direction the camera stands in (0 is south), its elevation, the height framed at the target, and the lens.
export function view({ t, az, el, s, fov, sx = 0, sy = 0 }, aspect) {
	const f = 1 / Math.tan((fov * D) / 2),
		dist = (s / 2) * f,
		a = az * D,
		e = el * D;
	const back = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
	const right = [Math.cos(a), 0, -Math.sin(a)];
	const up = [-Math.sin(a) * Math.sin(e), Math.cos(e), -Math.cos(a) * Math.sin(e)];
	const eye = back.map((c, i) => t[i] + c * dist);
	const near = Math.max(0.15, dist * 0.02),
		far = dist + 3000;
	const V = new Float32Array([
		right[0],
		up[0],
		back[0],
		0,
		right[1],
		up[1],
		back[1],
		0,
		right[2],
		up[2],
		back[2],
		0,
		-right.reduce((k, c, i) => k + c * eye[i], 0),
		-up.reduce((k, c, i) => k + c * eye[i], 0),
		-back.reduce((k, c, i) => k + c * eye[i], 0),
		1,
	]);
	const P = new Float32Array([
		f / aspect,
		0,
		0,
		0,
		0,
		f,
		0,
		0,
		-sx,
		-sy,
		(far + near) / (near - far),
		-1,
		0,
		0,
		(2 * far * near) / (near - far),
		0,
	]);
	return { eye, VP: mul(P, V) };
}

// `first` names the screens the opening view needs, so they are on their way while the programs are built.
export async function createCity(canvas, base, first) {
	const gl = await context(canvas, { antialias: true, alpha: false, powerPreference: "high-performance" });
	if (!gl) return null;
	const buffer = (data, layout) => {
		const vao = gl.createVertexArray();
		gl.bindVertexArray(vao);
		gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
		gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
		const stride = layout.reduce((a, c) => a + c, 0) * 4;
		let off = 0;
		layout.forEach((c, i) => {
			gl.enableVertexAttribArray(i);
			gl.vertexAttribPointer(i, c, gl.FLOAT, false, stride, off);
			off += c * 4;
		});
		return { vao, n: data.length / (stride / 4) };
	};
	const { data, from } = blocksMesh(),
		blocks = buffer(data, [3, 3, 3]);
	const quad = buffer(new Float32Array([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]), [2]);
	const plane = buffer(new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]), [2]);
	// The point facet, nose first along +x, one unit long.
	const tri = [
			[-0.5, 0.5],
			[-0.5, -0.5],
			[0.52, 0],
		],
		jm = [];
	for (let i = 0; i < 3; i++) {
		const [x0, z0] = tri[i],
			[x1, z1] = tri[(i + 1) % 3];
		let nx = z1 - z0,
			nz = x0 - x1;
		const l = Math.hypot(nx, nz);
		nx /= l;
		nz /= l;
		if (nx * x0 + nz * z0 < 0) {
			nx = -nx;
			nz = -nz;
		}
		const h = 0.24;
		jm.push(
			x0,
			-0.1,
			z0,
			nx,
			0,
			nz,
			x1,
			-0.1,
			z1,
			nx,
			0,
			nz,
			x1,
			h,
			z1,
			nx,
			0,
			nz,
			x0,
			-0.1,
			z0,
			nx,
			0,
			nz,
			x1,
			h,
			z1,
			nx,
			0,
			nz,
			x0,
			h,
			z0,
			nx,
			0,
			nz,
		);
	}
	for (const [x, z] of tri) jm.push(x, 0.24, z, 0, 1, 0);
	jm.push(-0.42, 0.3, 0, 0, 0, 1, 0.34, 0.3, 0, 0, 0, 1, -0.16, 1.75, 0, 0, 0, 1);
	const inst = gl.createBuffer(),
		JOBS = 40;
	const instanced = (o) => {
		gl.bindVertexArray(o.vao);
		gl.bindBuffer(gl.ARRAY_BUFFER, inst);
		for (const [i, off] of [
			[2, 0],
			[3, 16],
		]) {
			gl.enableVertexAttribArray(i);
			gl.vertexAttribPointer(i, 4, gl.FLOAT, false, 32, off);
			gl.vertexAttribDivisor(i, 1);
		}
		return o;
	};
	gl.bindBuffer(gl.ARRAY_BUFFER, inst);
	gl.bufferData(gl.ARRAY_BUFFER, JOBS * 32, gl.DYNAMIC_DRAW);
	const job = instanced(buffer(new Float32Array(jm), [3, 3])),
		glow = instanced(buffer(new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]), [2]));
	// Lettering: each piece is set by the browser, then projected from where the camera will stand onto its wall, so it is
	// paint in the scene and still sits exactly where the page put it.
	const aniso = gl.getExtension("EXT_texture_filter_anisotropic"),
		paints = new Map();
	const setPaint = (name, cv, rect, cam, plane) => {
		const P = paints.get(name) ?? { t: gl.createTexture() };
		paints.set(name, P);
		gl.bindTexture(gl.TEXTURE_2D, P.t);
		gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cv);
		gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
		gl.generateMipmap(gl.TEXTURE_2D);
		for (const [k, v] of [
			[gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR],
			[gl.TEXTURE_MAG_FILTER, gl.LINEAR],
			[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
			[gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
		])
			gl.texParameteri(gl.TEXTURE_2D, k, v);
		if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8); // last, or the sharpest level is skipped at rest
		const { eye, VP } = view(cam, rect.vw / rect.vh),
			I = invert(VP);
		const back = [
			Math.sin(cam.az * D) * Math.cos(cam.el * D),
			Math.sin(cam.el * D),
			Math.cos(cam.az * D) * Math.cos(cam.el * D),
		];
		const far = cam.s / 2 / Math.tan((cam.fov * D) / 2) + 48,
			n = plane ? plane.n : back,
			p = plane ? plane.p.map((c, i) => c + n[i] * 0.02) : eye.map((c, i) => c - back[i] * far),
			dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
		const at = (x, y) => {
			const X = (x / rect.vw) * 2 - 1,
				Y = 1 - (y / rect.vh) * 2,
				h = [0, 1, 2, 3].map((r) => I[r] * X + I[4 + r] * Y + I[8 + r] * 0.5 + I[12 + r]),
				d = [0, 1, 2].map((i) => h[i] / h[3] - eye[i]),
				k = (dot(p, n) - dot(eye, n)) / dot(d, n);
			return d.map((c, i) => eye[i] + c * k);
		};
		P.c = new Float32Array([
			...at(rect.x, rect.y),
			...at(rect.x + rect.w, rect.y),
			...at(rect.x, rect.y + rect.h),
			...at(rect.x + rect.w, rect.y + rect.h),
		]);
		P.n = plane ? n : null;
	};
	const texture = async (src, mips) => {
		// Decoded away from the page; an image element would be decoded again, on the page's own thread, as it is handed to WebGL.
		const img = await createImageBitmap(await (await fetch(base + src)).blob());
		const t = gl.createTexture();
		gl.bindTexture(gl.TEXTURE_2D, t);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
		img.close();
		if (mips) {
			gl.generateMipmap(gl.TEXTURE_2D);
			if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8);
		}
		return t;
	};
	const tex = {},
		films = {},
		loading = {};
	const load = (n) => {
		loading[n] ??= texture(`${n}.webp`, true).then((t) => {
			tex[n] = t;
		});
		return loading[n];
	};
	for (const n of first) load(n);
	const [shaders, light] = await Promise.all([
		programs(gl, {
			block: [VS_BLOCK, FS_BLOCK],
			screen: [VS_SCREEN, FS_SCREEN],
			water: [VS_WATER, FS_WATER],
			sky: [VS_SKY, FS_SKY],
			text: [VS_TEXT, FS_TEXT],
			job: [VS_JOB, FS_JOB],
			glow: [VS_GLOW, FS_GLOW],
		}),
		texture("light.webp", false),
	]);
	// A wall is dark until its picture is here; what the opening view does not need follows one at a time.
	const dark = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, dark);
	gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, 1, 1, 0, gl.RGB, gl.UNSIGNED_BYTE, new Uint8Array([14, 17, 19]));
	let screens = [];
	const show = async (list, first) => {
		screens = list;
		await Promise.all(first.map(load));
		return async (names = list.map((s) => s.tex)) => {
			for (const n of names) await load(n).catch(() => {});
		};
	};
	// The recording for a wall plays from its start each time the camera arrives, and costs nothing while it is away.
	const play = (name, go) => {
		let f = films[name];
		if (!f && !go) return;
		if (!f) {
			const v = document.createElement("video");
			v.muted = v.playsInline = true;
			v.loop = true;
			v.preload = "auto";
			f = films[name] = { v, fresh: false, on: false };
			for (const [ext, type] of [
				["webm", 'video/webm; codecs="vp9"'],
				["mp4", 'video/mp4; codecs="avc1.640028"'],
			]) {
				const e = document.createElement("source");
				e.src = `${base}${name}.${ext}`;
				e.type = type;
				v.append(e);
			}
			if (v.requestVideoFrameCallback) {
				const next = () => {
					f.fresh = true;
					v.requestVideoFrameCallback(next);
				};
				v.requestVideoFrameCallback(next);
			} else
				v.addEventListener("timeupdate", () => {
					f.fresh = true;
				});
		}
		if (go === f.on) return;
		f.on = go;
		if (go) {
			f.v.currentTime = 0;
			f.v.play().catch(() => {});
		} else f.v.pause();
	};
	const roll = () => {
		for (const [n, f] of Object.entries(films))
			if (f.on && f.fresh && f.v.readyState >= 2 && tex[n]) {
				f.fresh = false;
				gl.bindTexture(gl.TEXTURE_2D, tex[n]);
				gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, f.v);
				gl.generateMipmap(gl.TEXTURE_2D);
			}
	};
	const PL = planes(),
		G4 = new Float32Array(GRADS.flatMap((g) => g.slice(0, 4)));
	const C0 = new Float32Array(GRADS.flatMap((g) => hex(g[4]))),
		C1 = new Float32Array(GRADS.flatMap((g) => hex(g[5])));
	for (const { p, u } of Object.values(shaders)) {
		gl.useProgram(p);
		gl.uniform3fv(u.uPl ?? null, PL);
		gl.uniform1i(u.uLight ?? null, 0);
		gl.uniform1i(u.uTex ?? null, 1);
		gl.uniform1i(u.uRefl ?? null, 1);
		gl.uniform4fv(u.uG ?? null, G4);
		gl.uniform3fv(u.uC0 ?? null, C0);
		gl.uniform3fv(u.uC1 ?? null, C1);
	}

	const fbo = gl.createFramebuffer(),
		rtex = gl.createTexture(),
		rdepth = gl.createRenderbuffer();
	let W = 0,
		Hh = 0,
		rw = 0,
		rh = 0;
	const resize = (w, h) => {
		if (w === W && h === Hh) return;
		W = canvas.width = w;
		Hh = canvas.height = h;
		rw = Math.ceil(w / 2);
		rh = Math.ceil(h / 2);
		gl.bindTexture(gl.TEXTURE_2D, rtex);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, rw, rh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
		for (const [k, v] of [
			[gl.TEXTURE_MIN_FILTER, gl.LINEAR],
			[gl.TEXTURE_MAG_FILTER, gl.LINEAR],
			[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
			[gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
		])
			gl.texParameteri(gl.TEXTURE_2D, k, v);
		gl.bindRenderbuffer(gl.RENDERBUFFER, rdepth);
		gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, rw, rh);
		gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rtex, 0);
		gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rdepth);
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
	};

	// letters: { name: [r, g, b, a] }, straight colour.
	function draw(cam, env, time, jobs = null, letters = {}, far = false) {
		const { eye, VP } = view(cam, W / Hh),
			seen = {};
		const use = (name, mirror = 1) => {
			const { p, u } = shaders[name],
				last = seen[name];
			gl.useProgram(p);
			if (last !== mirror) gl.uniform1f(u.uMirror, mirror);
			seen[name] = mirror;
			if (last) return u;
			gl.uniform3fv(u.uEye, eye);
			gl.uniform3fv(u.uSun, env.sun);
			gl.uniform3fv(u.uSunCol, env.sunCol);
			gl.uniform3fv(u.uZen, env.zen);
			gl.uniform3fv(u.uHor, env.hor);
			gl.uniform3fv(u.uGlow, env.glow);
			gl.uniform4fv(u.uBounce, env.bounce);
			gl.uniform1f(u.uNight, env.night);
			gl.uniform1f(u.uMoon, env.moon);
			gl.uniform1f(u.uFlat, env.flat);
			gl.uniform1f(u.uT, time);
			gl.uniform1f(u.uSky, env.sky);
			gl.uniform2f(u.uRes, W, Hh);
			gl.uniformMatrix4fv(u.uVP, false, VP);
			return u;
		};
		// Is a flat thing in the picture at all? Its corners, or their mirror images, all beyond one edge means no.
		const inView = (pts, my) => {
			const out = [0, 0, 0, 0, 0];
			for (const [x, y, z] of pts) {
				const c = [0, 1, 3].map((r) => VP[r] * x + VP[4 + r] * y * my + VP[8 + r] * z + VP[12 + r]);
				if (c[0] > c[2]) out[0]++;
				if (c[0] < -c[2]) out[1]++;
				if (c[1] > c[2]) out[2]++;
				if (c[1] < -c[2]) out[3]++;
				if (c[2] < 0) out[4]++;
			}
			return !out.some((k) => k === pts.length);
		};
		// Nearest first, and each screen before its wall, so what they hide costs nothing.
		const away = OUTLINES.map((o) => Math.min(...o.map(([x, z]) => Math.hypot(x - eye[0], z - eye[2])))),
			order = [0, 1, 2, 3].sort((a, b) => away[a] - away[b]);
		// A wall that is passed twice changes its picture while nobody sees it: `from` and `to` are the camera's way round.
		const faces = screens.filter(
			(s) =>
				cam.az > (s.from ?? -9e9) && cam.az <= (s.to ?? 9e9) && s.n[0] * (eye[0] - s.o[0]) + s.n[2] * (eye[2] - s.o[2]) > 0,
		);
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, light);
		gl.activeTexture(gl.TEXTURE1);
		const hang = (s, mirror) => {
			const x = s.u.map((c) => c * s.w),
				a = s.o;
			if (
				!inView(
					[a, [a[0] + x[0], a[1], a[2] + x[2]], [a[0], a[1] + s.h, a[2]], [a[0] + x[0], a[1] + s.h, a[2] + x[2]]],
					mirror,
				)
			)
				return;
			const u = use("screen", mirror);
			gl.bindTexture(gl.TEXTURE_2D, tex[s.tex] ?? dark);
			gl.uniform3fv(u.uO, s.o);
			gl.uniform3fv(u.uU, s.u);
			gl.uniform3fv(u.uN, s.n);
			gl.uniform2f(u.uS, s.w, s.h);
			gl.uniform3fv(u.uWall, WALLS[s.own]);
			gl.uniform1i(u.uOwn, s.own);
			gl.bindVertexArray(quad.vao);
			gl.enable(gl.POLYGON_OFFSET_FILL);
			gl.drawArrays(gl.TRIANGLES, 0, 6);
			gl.disable(gl.POLYGON_OFFSET_FILL);
		};
		const solids = (mirror) => {
			let u;
			// The reflection looks into the blocks from below, where they are open.
			if (mirror > 0) gl.enable(gl.CULL_FACE);
			for (const b of order) {
				if (env.flat < 1) for (const s of faces) if (s.own === b) hang(s, mirror);
				u = use("block", mirror);
				gl.bindVertexArray(blocks.vao);
				gl.drawArrays(gl.TRIANGLES, from[b], from[b + 1] - from[b]);
			}
			if (far && env.flat < 1) {
				for (const [x, z] of FAR) {
					const M = VP.slice();
					for (let i = 0; i < 4; i++) M[12 + i] += VP[i] * x + VP[8 + i] * z;
					gl.uniformMatrix4fv(u.uVP, false, M);
					gl.uniform3f(u.uEye, eye[0] - x, eye[1], eye[2] - z);
					gl.drawArrays(gl.TRIANGLES, 0, blocks.n);
				}
				gl.uniformMatrix4fv(u.uVP, false, VP);
				gl.uniform3fv(u.uEye, eye);
			}
			gl.disable(gl.CULL_FACE);
			if (jobs) {
				u = use("job", mirror);
				gl.bindVertexArray(job.vao);
				gl.drawArraysInstanced(gl.TRIANGLES, 0, 24, jobs.length / 8);
			}
			if (mirror < 0) lettering(-1);
		};
		const lettering = (mirror) => {
			const { p, u } = shaders.text;
			let first = true;
			for (const [name, ink] of Object.entries(letters)) {
				const P = paints.get(name);
				// The heading in the sky would be mirrored right behind the paragraph under it.
				if (
					!P ||
					ink[3] <= 0 ||
					(mirror < 0 && !P.n) ||
					(P.n && P.n[0] * (eye[0] - P.c[0]) + P.n[2] * (eye[2] - P.c[2]) < 0)
				)
					continue;
				if (first) {
					first = false;
					gl.useProgram(p);
					gl.uniformMatrix4fv(u.uVP, false, VP);
					gl.uniform1f(u.uMirror, mirror);
					gl.bindVertexArray(quad.vao);
					gl.enable(gl.BLEND);
					gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
					gl.enable(gl.POLYGON_OFFSET_FILL);
					gl.depthMask(false);
				}
				gl.uniform3fv(u.uC, P.c);
				gl.uniform4f(u.uInk, ink[0], ink[1], ink[2], ink[3] * (mirror < 0 ? 0.55 : 1));
				gl.bindTexture(gl.TEXTURE_2D, P.t);
				gl.drawArrays(gl.TRIANGLES, 0, 6);
			}
			if (!first) {
				gl.disable(gl.BLEND);
				gl.disable(gl.POLYGON_OFFSET_FILL);
				gl.depthMask(true);
			}
		};
		if (jobs) {
			gl.bindBuffer(gl.ARRAY_BUFFER, inst);
			gl.bufferSubData(gl.ARRAY_BUFFER, 0, jobs);
		}
		gl.enable(gl.DEPTH_TEST);
		gl.disable(gl.BLEND);
		gl.polygonOffset(0, -4); // no slope: a wall seen edge on would come out through the block before it
		if (env.flat < 1) {
			gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
			gl.viewport(0, 0, rw, rh);
			gl.clearColor(0, 0, 0, 0);
			gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
			solids(-1);
		}
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		gl.viewport(0, 0, W, Hh);
		gl.clear(gl.DEPTH_BUFFER_BIT);
		solids(1);
		use("water");
		gl.bindTexture(gl.TEXTURE_2D, rtex);
		gl.bindVertexArray(plane.vao);
		gl.drawArrays(gl.TRIANGLES, 0, 6);
		if (env.flat < 1) {
			gl.depthFunc(gl.LEQUAL);
			const u = use("sky");
			gl.uniformMatrix4fv(u.uInv, false, invert(VP));
			gl.bindVertexArray(quad.vao);
			gl.drawArrays(gl.TRIANGLES, 0, 6);
			gl.depthFunc(gl.LESS);
		}
		if (jobs) {
			const { p, u: g } = shaders.glow;
			gl.useProgram(p);
			gl.uniformMatrix4fv(g.uVP, false, VP);
			gl.uniform1f(g.uPower, 0.85 * env.night);
			gl.bindVertexArray(glow.vao);
			gl.enable(gl.BLEND);
			gl.blendFunc(gl.ONE, gl.ONE);
			gl.depthMask(false);
			gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, jobs.length / 8);
			gl.depthMask(true);
			gl.disable(gl.BLEND);
		}
		lettering(1);
	}
	return { gl, draw, resize, setPaint, show, play, roll };
}

// Light over the day. tau 0..1 walks the four baked suns, night fades the day out.
const mix = (a, b, t) => a.map((c, i) => c + (b[i] - c) * t);
const STOPS = [0, 0.3, 0.62, 1];
const dusk = (t, ...c) => {
	let i = 0;
	while (i < 2 && t > STOPS[i + 1]) i++;
	const f = (t - STOPS[i]) / (STOPS[i + 1] - STOPS[i]);
	return mix(c[i], c[i + 1], f * f * (3 - 2 * f));
};
// `dark` is the other theme: the same place by night from the first frame to the last. The sun goes down on the way there,
// and a moon stands where a morning sun would, so its shadows and its bounce are the baked ones.
const MOON = [0.08, 0.115, 0.16];
export function light(tau, night, flat, dark = 0) {
	tau += (0.16 - tau) * dark;
	const day = (1 - night) * (1 - dark),
		n = 1 - day;
	const x = Math.min(2.999, Math.max(0, tau * 3)),
		i = Math.floor(x),
		f = x - i;
	const az = SUNS[i][0] + (SUNS[i + 1][0] - SUNS[i][0]) * f,
		el = SUNS[i][1] + (SUNS[i + 1][1] - SUNS[i][1]) * f;
	const sun = [Math.sin(az * D) * Math.cos(el * D), Math.sin(el * D), -Math.cos(az * D) * Math.cos(el * D)];
	const bounce = [0, 0, 0, 0];
	bounce[i] = 1 - f;
	bounce[i + 1] = f;
	return {
		sun,
		bounce,
		night: n,
		moon: dark,
		flat,
		sky: (0.78 - 0.3 * tau) * day + 0.05 * dark,
		sunCol: mix([1.32, 1.2, 1.02], [1.5, 0.85, 0.45], tau ** 1.4).map((c, k) => c * day + MOON[k] * dark),
		zen: dusk(
			n,
			mix([0.93, 0.88, 0.78], [0.9, 0.7, 0.52], tau),
			[0.78, 0.27, 0.12],
			[0.018, 0.055, 0.14],
			[0.0044, 0.0056, 0.0065],
		),
		hor: dusk(
			n,
			mix([0.98, 0.9, 0.77], [0.98, 0.66, 0.4], tau),
			[0.95, 0.38, 0.14],
			[0.06, 0.1, 0.2],
			[0.012, 0.02, 0.027],
		).map((c, k) => c + [0, 0.008, 0.016][k] * dark),
		glow: mix(mix([0.02, 0.01, 0], [0.4, 0.12, 0.0], tau), [0.0, 0.0, 0.0], n),
	};
}

// Jobs leave the tower orange, stop at a block, and come back green. Paths run down the middle of the channel, in mark units.
const PATHS = [
	[
		[26, 41],
		[23.6, 41],
		[19.5, 32.5],
		[16.2, 26],
		[13, 19.4],
		[11.2, 16],
	],
	[
		[38, 41],
		[40.4, 41],
		[44.5, 32.5],
		[47.8, 26],
		[51, 19.4],
		[52.8, 16],
	],
	[
		[26, 41],
		[23.6, 41],
		[27.5, 48.6],
		[31, 55.4],
		[33, 55.4],
		[36.5, 48.6],
		[40.8, 40],
		[42.6, 37.6],
	],
	[
		[32, 27.6],
		[30, 25],
		[20, 25],
		[16.4, 26.4],
		[19.4, 32.6],
		[21, 37.4],
	],
	[
		[32, 27.6],
		[34, 25],
		[44, 25],
		[47.6, 26.4],
		[44.6, 32.6],
		[41.4, 39],
	],
	[
		[38, 41],
		[40.4, 41],
		[36.6, 48.6],
		[33, 55.6],
		[32, 62],
		[34, 68],
		[44, 72.5],
		[62, 73],
	],
	[
		[26, 41],
		[23.6, 41],
		[27.4, 48.6],
		[31, 55.6],
		[32, 62],
		[30, 69],
		[20, 73],
		[9, 73],
	],
	...FAR.map(([x, z], i) => {
		const e = 40 + i * 9,
			s = Math.sign(x),
			side = z > 0;
		return side
			? [
					[32, 58],
					[32, 66],
					[32 + s * 14, 74],
					[32 + s * 40, 84],
					[32 + x * 0.5 + e / 4, 32 + z * 0.62],
					[32 + x, 32 + z + 34],
					[32 + x, 32 + z + 16],
				]
			: [
					[32 + s * 4, 1],
					[32 + s * 9, -6],
					[32 + s * 26, -18],
					[32 + x * 0.4, -30 + z * 0.3],
					[32 + x * 0.8 + e / 5, 32 + z * 0.66],
					[32 + x, 70 + z],
					[32 + x, 50 + z],
				];
	}),
].map((w) => {
	const at = (t) => {
		const n = w.length - 1,
			x = Math.min(n - 1e-6, Math.max(0, t * n)),
			i = Math.floor(x),
			f = x - i,
			P = (k) => w[Math.min(n, Math.max(0, k))];
		return [0, 1].map((c) => {
			const [a, b, d, e] = [P(i - 1)[c], P(i)[c], P(i + 1)[c], P(i + 2)[c]];
			return 0.5 * (2 * b + (d - a) * f + (2 * a - 5 * b + 4 * d - e) * f * f + (3 * b - a - 3 * d + e) * f ** 3);
		});
	};
	const pts = Array.from({ length: 121 }, (_, i) => at(i / 120)),
		cum = [0];
	for (let i = 1; i < 121; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
	const L = cum[120];
	return {
		L,
		at: (d) => {
			d = Math.min(L, Math.max(0, d));
			let i = 1;
			while (i < 120 && cum[i] < d) i++;
			const f = (d - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
			return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f];
		},
	};
});
const OUT = hex("ffa24d"),
	HOME = hex("0becbb"),
	CREW = [0, 1, 2, 3, 4, 5, 6, 0, 1, 2, 3, 4, 0, 2, ...Array.from({ length: 24 }, (_, i) => 7 + (i % FAR.length))];
const ease = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
export function jobsAt(time, size, open, far = 0) {
	const crew = far ? CREW : CREW.slice(0, 14),
		out = new Float32Array(crew.length * 8);
	crew.forEach((c, i) => {
		const { L, at } = PATHS[c],
			go = L / (c > 6 ? 5 : 2.6),
			stay = 3.2,
			cycle = 2 * go + stay + 1.5,
			t = (time + i * 7.31) % cycle;
		const back = t > go + stay,
			d = back ? L - ease((t - go - stay) / go) * L : ease(t / go) * L,
			e = 0.15;
		const [x, y] = at(d),
			[x0, y0] = at(d - e),
			[x1, y1] = at(d + e),
			s = back ? -1 : 1;
		const grow = Math.min(1, t / 0.7, Math.max(0, cycle - 1.5 - t) / 0.7) * (c > 6 ? far : c > 4 ? open : 1),
			done_ = ease((t - go - 0.8) / 1.6);
		const lane = 0.42 * s,
			dx = x1 - x0,
			dy = y1 - y0,
			l = Math.hypot(dx, dy) || 1;
		const turn = Math.atan2(-dy, dx) + (back ? Math.PI : t > go ? Math.PI * ease((t - go) / stay) : 0);
		out.set(
			[
				x - 32 - (dy / l) * lane,
				y - 32 + (dx / l) * lane,
				turn,
				1.25 * size * Math.max(grow, 0),
				...OUT.map((v, k) => v + (HOME[k] - v) * done_),
				t > go && t < go + stay ? 0 : 1,
			],
			i * 8,
		);
	});
	return out;
}
