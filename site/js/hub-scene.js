// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The PanCode mark as a relief: one solid block for every package in PanHub, standing on the page. The page is the ground, one unit
// is one CSS pixel, so a block at height 0 lies exactly where the mark's drawing puts it. No library. hub.js says where the blocks go.
import { clamp, FACETS, mix } from "./docs-scene.js";
import { inset, room } from "./hub-mark.js";

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const HEAD = `#version 300 es
precision highp float; precision highp sampler2D;
uniform float night, eyeZ, top; uniform vec2 eye, view, res; uniform sampler2D relief;
const float TALL=256.;
vec3 lin(vec3 c){return mix(c/12.92,pow((c+.055)/1.055,vec3(2.4)),step(.04045,c));}
vec3 srgb(vec3 c){c=clamp(c,0.,1.);return mix(c*12.92,1.055*pow(c,vec3(1./2.4))-.055,step(.0031308,c));}
float hash(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
float noise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),f.x),f.y);}
vec4 look(vec2 p,float l){vec2 q=p/view;q.y=1.-q.y;return textureLod(relief,(q+.25)/1.5,l);}
float tall(vec2 p,float l){return look(p,l).r*TALL;}
// The sun stands to the upper left, before the page. A point is in shade when something between it and the sun stands taller than the ray.
const vec3 SUN=vec3(-.36,-.42,.83);
float sunlit(vec3 p){if(top<=p.z)return 1.;float s=1.,n=fract(52.9829*fract(dot(gl_FragCoord.xy,vec2(.06711,.00584)))),k=ceil(clamp((top+4.-p.z)/5.,4.,22.)),step_=(top+4.-p.z)/k;vec2 d=SUN.xy/SUN.z;
 for(float i=0.;i<k&&s>.01;i++){float h=(i+n)*step_+.8;float o=tall(p.xy+d*h,min(1.+h*.018,3.))-p.z-h;s=min(s,1.-smoothstep(-.12*h-1.2,.12*h+1.2,o));}
 return s;}
float open(vec3 p){return 1./(1.+max(tall(p.xy,3.)-p.z,0.)*.014+max(tall(p.xy,5.)-p.z,0.)*.020);}
`;
const SHADERS = {
	// The heights of all blocks, seen from straight above: what shade and closeness are read from.
	relief: [
		`#version 300 es
layout(location=0)in vec3 p;uniform vec4 at;uniform float up;uniform vec2 view;out float h;void main(){h=up;vec2 q=(at.xy+p.xy*at.z)/view;q=(q+.25)/1.5*2.-1.;gl_Position=vec4(q.x,-q.y,p.z>.5?0.:1.,1);}`,
		`#version 300 es
precision highp float;in float h;uniform vec3 ca,cb;out vec4 o;void main(){o=vec4(h/256.,(ca+cb)*.5);}`,
	],
	ground: [
		`#version 300 es
layout(location=0)in vec2 q;uniform vec2 view;out vec2 p;void main(){p=q*view;gl_Position=vec4(q.x*2.-1.,1.-q.y*2.,.9999,1);}`,
		`${HEAD}in vec2 p;uniform vec3 shade;out vec4 o;void main(){vec3 w=vec3(p,0);if(look(p,4.).r+look(p,5.).r+tall(p+SUN.xy/SUN.z*top*.5,4.)<=0.){o=vec4(0);return;}float s=sunlit(w),a=open(w);vec3 near=lin(clamp(look(p,4.).gba*.55+look(p,5.).gba*.45,0.,1.));
 // Colour comes off the blocks onto the page: a tint in their shade by day, their own light by night.
 if(night>.5){float d=clamp((1.-s)*.45+(1.-a)*.30,0.,.8);o=vec4(srgb(near*.075*(.5+.5*s)),d);return;}
 float d=(1.-s)*.30+(1.-a)*.26;o=vec4(mix(shade,srgb(near*.35),.55)*d,d);}`,
	],
	block: [
		`#version 300 es
layout(location=0)in vec3 p;layout(location=1)in vec3 n;layout(location=2)in vec3 e;uniform vec4 at;uniform float up,eyeZ;uniform vec2 eye,view;out vec3 w,N;out vec2 g;out float edge;
void main(){N=n;g=e.xy;edge=e.z*at.z;w=vec3(at.xy+p.xy*at.z,p.z*up);float k=eyeZ/(eyeZ-w.z);vec2 s=eye+(w.xy-eye)*k;vec2 c=s/view*2.-1.;gl_Position=vec4(c.x,-c.y,.9-w.z/400.,1);}`,
		`${HEAD}in vec3 w,N;in vec2 g;in float edge;uniform vec4 at,ends,face,cell;uniform vec3 ca,cb;uniform float up,hot,dim,ink;uniform sampler2D faces;out vec4 o;
void main(){vec2 gd=ends.zw-ends.xy;vec3 base=mix(ca,cb,clamp(dot(g-ends.xy,gd)/dot(gd,gd),0.,1.));vec3 al=lin(base);bool top_=N.z>.5;
 vec3 v=normalize(vec3(eye,eyeZ)-w),n=N;float rise=smoothstep(0.,14.,up);
 vec2 st=top_?g:vec2(abs(N.x)>.7?w.y:w.x,w.z)/at.z;float px=length(fwidth(st));
 al*=1.+rise*((noise(st*1.4)*.6+noise(st*4.2)*.4-.5)*.09+(noise(st*34.)-.5)*.10*smoothstep(.10,.02,px));
 float ma=0.,cut=0.;
 // The lid's edge is turned a little toward its side, so each edge takes the light its own way.
 float rim=top_?smoothstep(3.4,.4,edge)*rise:0.;if(top_)n=normalize(vec3(N.xy*rim*1.15,1.));
 if(top_&&ink>0.){vec2 q=(g-face.xy)/face.z+.5;if(min(q.x,q.y)>0.&&max(q.x,q.y)<1.){vec2 u=(cell.xy+q*cell.zw),dx=dFdx(u),dy=dFdy(u);float k=1.3/(face.z*at.z);
  float a=textureGrad(faces,u,dx,dy).a,b=textureGrad(faces,u-vec2(.77,.64)*k*cell.zw,dx,dy).a;
  // Cut into the block: its upper left wall is in shade, the far lip catches the light.
  ma=a*ink;cut=(clamp(b-a,0.,1.)*.45-clamp(a-b,0.,1.)*.55)*ink;}}
 float s=sunlit(w+vec3(N.xy*(top_?0.:1.5),.6)),a=open(w+vec3(N.xy*2.,.5)),c=max(dot(n,SUN),0.);
 vec3 near=lin(clamp(look(w.xy+N.xy*(top_?0.:10.),4.).gba,0.,1.));
 vec3 sky=vec3(.36,.38,.40),sun=vec3(1.10,1.03,.92)*.80;
 vec3 day=al*(sky*(.45+.55*a)*(top_?1.:.80)+sun*c*s+(top_?vec3(0):near*.22));
 vec3 h=normalize(v+SUN);float g=pow(max(dot(n,h),0.),42.);day+=vec3(1.,.97,.9)*g*s*(.05+.20*rim)*rise;
 vec3 lamp=vec3(1.,.50,.16),nite;
 if(top_)nite=al*(.34+.20*a+.46*c*s)+al*rim*(.12+.62*c)+al*hot*.35;
 else{float k=w.z/max(up,1.);nite=al*(.09+.26*k)+(al*1.5+lamp*.22)*(.55*exp(-w.z*.055)+.10*exp(-w.z*.014))*rise;}
 vec3 col=mix(day,nite,night);
 col*=1.-ma*mix(.74,.80,night);col*=1.+cut*.8;
 col=mix(col,al,1.-rise);
 col=mix(col,mix(vec3(.80,.78,.72),vec3(.022,.028,.032),night)*(.6+.4*s),dim*.86);
 o=vec4(srgb(col)+(hash(gl_FragCoord.xy)-.5)/220.,1.);}`,
	],
};

/** blocks: [{ facet, poly, paint }], the outline of each block in the mark's grid and a function that draws its face as a 64 unit picture. */
export function createRelief(canvas, blocks) {
	const gl = canvas.getContext("webgl2", { antialias: true, alpha: true, premultipliedAlpha: true });
	if (!gl) return null;
	const P = {};
	for (const [name, sources] of Object.entries(SHADERS)) {
		const p = gl.createProgram();
		for (const [i, source] of sources.entries()) {
			const s = gl.createShader(i ? gl.FRAGMENT_SHADER : gl.VERTEX_SHADER);
			gl.shaderSource(s, source);
			gl.compileShader(s);
			if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`${name}: ${gl.getShaderInfoLog(s)}`);
			gl.attachShader(p, s);
		}
		gl.linkProgram(p);
		if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
		const u = {};
		for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
			const { name: uniform } = gl.getActiveUniform(p, i);
			u[uniform] = gl.getUniformLocation(p, uniform);
		}
		P[name] = { p, u };
	}
	const mesh = (sizes, data) => {
		const v = gl.createVertexArray();
		gl.bindVertexArray(v);
		gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
		const stride = sizes.reduce((a, b) => a + b);
		let at = 0;
		for (const [i, n] of sizes.entries()) {
			gl.enableVertexAttribArray(i);
			gl.vertexAttribPointer(i, n, gl.FLOAT, false, stride * 4, at * 4);
			at += n;
		}
		return { v, n: data.length / stride };
	};
	const quad = mesh([2], [0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]);
	// Local to the block's middle: a lid at 1 and walls from 0 to 1. A vertex keeps its place in the mark, for the colour, and its distance to the edge.
	const parts = blocks.map(({ facet, poly, shut }) => {
		const [cx, cy, r] = room(poly);
		const solid = (outline) => {
			const d = [];
			outline.forEach((p, i) => {
				const q = outline[(i + 1) % outline.length];
				const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
				if (l < 1e-4) return;
				const n = [(q[1] - p[1]) / l, (p[0] - q[0]) / l];
				const far = n[0] * (p[0] - cx) + n[1] * (p[1] - cy);
				d.push(0, 0, 1, ...n, 1, cx, cy, far);
				for (const e of [p, q]) d.push(e[0] - cx, e[1] - cy, 1, ...n, 1, ...e, 0);
				for (const [e, z] of [
					[p, 0],
					[q, 0],
					[q, 1],
					[p, 0],
					[q, 1],
					[p, 1],
				])
					d.push(e[0] - cx, e[1] - cy, z, ...n, 0, ...e, 9);
			});
			return mesh([3, 3, 3], d);
		};
		const { g, c } = FACETS[facet];
		return {
			cx,
			cy,
			r,
			reach: Math.max(...poly.map(([x, y]) => Math.hypot(x - cx, y - cy))),
			g,
			ca: hex(c[0]),
			cb: hex(c[1]),
			whole: shut === false ? null : solid(poly),
			cut: solid(inset(poly, 0.17)),
		};
	});
	// Every package's face, drawn once into one picture.
	const side = Math.ceil(Math.sqrt(blocks.length));
	const tile = Math.min(160, Math.floor(2048 / side));
	const faces = gl.createTexture();
	{
		const c = document.createElement("canvas");
		c.width = c.height = side * tile;
		const x = c.getContext("2d");
		for (const [i, { paint }] of blocks.entries()) {
			x.setTransform(tile / 72, 0, 0, tile / 72, ((i % side) + 0.5) * tile, (Math.floor(i / side) + 0.5) * tile);
			x.translate(-32, -32);
			paint(x);
		}
		gl.bindTexture(gl.TEXTURE_2D, faces);
		gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
		gl.generateMipmap(gl.TEXTURE_2D);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
	}
	const RW = 1536;
	const RH = 1024;
	const relief = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, relief);
	gl.texStorage2D(gl.TEXTURE_2D, 9, gl.RGBA8, RW, RH);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	const frame = gl.createFramebuffer();
	gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
	gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, relief, 0);
	gl.bindFramebuffer(gl.FRAMEBUFFER, null);
	let W = 1;
	let H = 1;
	let night = 0;
	let shade = [0, 0, 0];
	return {
		parts,
		theme(dark, ink) {
			night = dark ? 1 : 0;
			shade = hex(ink);
		},
		size(w, h, ratio) {
			W = w;
			H = h;
			canvas.width = Math.round(w * ratio);
			canvas.height = Math.round(h * ratio);
		},
		/** poses[i]: { x, y, u, up, hot, dim, ink }: the middle of the block in the window, pixels per grid unit, height. eye: { x, y, z } in the same pixels. */
		draw(poses, eye) {
			const top = Math.max(0, ...poses.map((o) => o.up));
			// From the tallest down, so what a tall block hides is never coloured in.
			const seen = poses
				.map((_, i) => i)
				.filter((i) => poses[i].y > -300 && poses[i].y < H + 300)
				.sort((a, b) => poses[b].up - poses[a].up);
			const use = ({ p, u }) => {
				gl.useProgram(p);
				gl.uniform2f(u.view ?? null, W, H);
				gl.uniform2f(u.eye ?? null, eye.x, eye.y);
				gl.uniform1f(u.eyeZ ?? null, eye.z);
				gl.uniform1f(u.night ?? null, night);
				gl.uniform1f(u.top ?? null, top);
				gl.uniform1i(u.relief ?? null, 0);
				gl.uniform1i(u.faces ?? null, 1);
				return u;
			};
			const go = (m) => {
				gl.bindVertexArray(m.v);
				gl.drawArrays(gl.TRIANGLES, 0, m.n);
			};
			gl.disable(gl.BLEND);
			gl.disable(gl.DEPTH_TEST);
			gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
			gl.viewport(0, 0, RW, RH);
			gl.clearColor(0, 0, 0, 0);
			gl.clear(gl.COLOR_BUFFER_BIT);
			let u = use(P.relief);
			for (const i of seen.toReversed()) {
				const o = poses[i];
				gl.uniform4f(u.at ?? null, o.x, o.y, o.u, 0);
				gl.uniform1f(u.up ?? null, Math.max(0, o.up));
				gl.uniform3fv(u.ca ?? null, parts[i].ca);
				gl.uniform3fv(u.cb ?? null, parts[i].cb);
				go(parts[i].cut);
			}
			gl.bindFramebuffer(gl.FRAMEBUFFER, null);
			gl.activeTexture(gl.TEXTURE1);
			gl.bindTexture(gl.TEXTURE_2D, faces);
			gl.activeTexture(gl.TEXTURE0);
			gl.bindTexture(gl.TEXTURE_2D, relief);
			gl.generateMipmap(gl.TEXTURE_2D);
			gl.viewport(0, 0, canvas.width, canvas.height);
			gl.clearColor(0, 0, 0, 0);
			gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
			// Only the page near a block can be in its shade or its light.
			const ratio = canvas.width / W;
			const near = (k, side) => seen.map((i) => poses[i][k] + side * (parts[i].r * 4 * poses[i].u + top + 40));
			const box = seen.length && [
				Math.min(...near("x", -1)),
				Math.min(...near("y", -1)),
				Math.max(...near("x", 1)),
				Math.max(...near("y", 1)),
			];
			if (box) {
				gl.enable(gl.SCISSOR_TEST);
				gl.scissor(box[0] * ratio, (H - box[3]) * ratio, (box[2] - box[0]) * ratio, (box[3] - box[1]) * ratio);
				u = use(P.ground);
				gl.uniform3fv(u.shade ?? null, shade);
				go(quad);
				gl.disable(gl.SCISSOR_TEST);
			}
			gl.enable(gl.CULL_FACE);
			gl.cullFace(gl.FRONT);
			gl.enable(gl.DEPTH_TEST);
			gl.depthFunc(gl.LEQUAL);
			u = use(P.block);
			for (const i of seen) {
				const o = poses[i];
				const p = parts[i];
				gl.uniform4f(u.at ?? null, o.x, o.y, o.u, 0);
				gl.uniform1f(u.up ?? null, Math.max(0, o.up));
				gl.uniform4fv(u.ends ?? null, p.g);
				gl.uniform3fv(u.ca ?? null, p.ca);
				gl.uniform3fv(u.cb ?? null, p.cb);
				gl.uniform1f(u.hot ?? null, o.hot);
				gl.uniform1f(u.dim ?? null, o.dim);
				gl.uniform1f(u.ink ?? null, o.ink);
				// The tallest block near enough to put this one in its shade.
				const over = seen.find((j) => {
					const q = poses[j];
					return Math.hypot(q.x - o.x, q.y - o.y) < parts[j].reach * q.u + p.reach * o.u + q.up * 0.7;
				});
				gl.uniform1f(u.top ?? null, poses[over].up);
				gl.uniform4f(u.face ?? null, p.cx, p.cy, clamp(p.r * 1.62, 2, 9), 0);
				gl.uniform4f(u.cell ?? null, (i % side) / side, Math.floor(i / side) / side, 1 / side, 1 / side);
				go(o.up < 0.5 ? p.whole : p.cut);
			}
			gl.disable(gl.CULL_FACE);
			gl.bindVertexArray(null);
		},
		/** Where the top of a block shows in the window. */
		top: (o, eye) => {
			const k = eye.z / (eye.z - o.up);
			return { x: eye.x + (o.x - eye.x) * k, y: eye.y + (o.y - eye.y) * k, k };
		},
	};
}
export { clamp, mix };
