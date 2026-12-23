// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// What every scene starts with. The page is shown first, because making a context can hold it up for longer than all its text takes.
export async function context(canvas, options) {
	await new Promise((ok) => requestAnimationFrame(() => setTimeout(ok)));
	return canvas.getContext("webgl2", options);
}

// The programs of a scene: { name: [vertex, fragment] } becomes { name: { p, u } }, u being its uniforms by name. The driver gets
// all of them at once and is asked about them only when it is done, so the page never stands still while it compiles.
export async function programs(gl, sources, head = "") {
	const done = gl.getExtension("KHR_parallel_shader_compile")?.COMPLETION_STATUS_KHR,
		made = Object.entries(sources).map(([name, pair]) => {
			const p = gl.createProgram(),
				shaders = [gl.VERTEX_SHADER, gl.FRAGMENT_SHADER].map((kind, i) => {
					const s = gl.createShader(kind);
					gl.shaderSource(s, head + pair[i]);
					gl.compileShader(s);
					gl.attachShader(p, s);
					return s;
				});
			gl.linkProgram(p);
			return { name, p, shaders };
		}),
		out = {};
	for (const { name, p, shaders } of made) {
		while (done && !gl.getProgramParameter(p, done)) await new Promise((ok) => setTimeout(ok, 4));
		if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost())
			throw new Error([name, ...shaders.map((s) => gl.getShaderInfoLog(s)), gl.getProgramInfoLog(p)].join(" "));
		const u = {};
		for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
			const uniform = gl.getActiveUniform(p, i).name.replace("[0]", "");
			u[uniform] = gl.getUniformLocation(p, uniform);
		}
		out[name] = { p, u };
	}
	return out;
}
