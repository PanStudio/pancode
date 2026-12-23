// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Local loopback reverse proxy for site captures using a local AI gateway via
// an operator-supplied scratch-home helper script and alias-to-model map JSON.
// Never touches ~/.config/pancode directly and never exposes upstream host
// names, private IPs, gateway model prefixes, or credentials to the sandbox.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { join, resolve } from "node:path";

export const LOCAL_MODELS = {
	"qwen4-35b": {
		label: "Qwen 4 35B",
		contextWindow: 262144,
	},
	"qwen3.8-27b": {
		label: "Qwen 3.8 27B",
		contextWindow: 262144,
	},
	"gemma-4-26b": {
		label: "Gemma 4 26B",
		contextWindow: 131072,
	},
};

function readModelMap(mapPath) {
	if (!mapPath) {
		throw new Error(
			"Local AI captures require --model-map <path> or PANCODE_CAPTURE_MODEL_MAP pointing to a JSON map of alias -> upstream model id.",
		);
	}
	const resolved = resolve(mapPath);
	if (!existsSync(resolved)) {
		throw new Error(`Model map file not found: ${resolved}`);
	}
	const raw = JSON.parse(readFileSync(resolved, "utf8"));
	const aliasToReal = new Map();
	for (const alias of Object.keys(LOCAL_MODELS)) {
		const target = raw?.[alias];
		if (typeof target !== "string" || !target.trim()) {
			throw new Error(`Model map ${resolved} is missing a non-empty target for alias "${alias}".`);
		}
		aliasToReal.set(alias, target.trim());
	}
	return aliasToReal;
}

function readScratchGatewayConfig(smokeDir, smokeScript) {
	if (!smokeScript) {
		throw new Error(
			"Local AI captures require --smoke-home-script <path> or PANCODE_CAPTURE_SMOKE_HOME pointing to the scratch-home setup helper.",
		);
	}
	const resolvedScript = resolve(smokeScript);
	if (!existsSync(resolvedScript)) {
		throw new Error(`Scratch-home helper script not found: ${resolvedScript}`);
	}
	mkdirSync(smokeDir, { recursive: true });
	if (!existsSync(join(smokeDir, "config/settings.yaml")) || !existsSync(join(smokeDir, "config/credentials.yaml"))) {
		execFileSync(resolvedScript, [smokeDir], { stdio: ["ignore", "ignore", "pipe"] });
	}
	const parsed = JSON.parse(
		execFileSync(
			"python3",
			[
				"-c",
				[
					"import json, sys, yaml",
					"cfg = yaml.safe_load(open(sys.argv[1]))",
					"creds = yaml.safe_load(open(sys.argv[2]))",
					"conn = cfg['connections'][0]",
					"entry = creds['entries'].get(conn['auth']['apiKeyRef'], {})",
					"key = entry.get('key', '') if isinstance(entry, dict) else str(entry)",
					"print(json.dumps({'url': conn['url'].rstrip('/'), 'key': key, 'defaultModel': conn.get('defaultModel', '')}))",
				].join("\n"),
				join(smokeDir, "config/settings.yaml"),
				join(smokeDir, "config/credentials.yaml"),
			],
			{ encoding: "utf8" },
		),
	);
	if (!parsed.url || !parsed.key) {
		throw new Error(`Scratch home at ${smokeDir} did not populate a gateway url and credential.`);
	}
	return parsed;
}

function rewriteRealToAlias(text, realToAlias) {
	let out = text;
	for (const [real, alias] of realToAlias) {
		if (out.includes(real)) out = out.replaceAll(real, alias);
	}
	return out;
}

export async function startLocalAiProxy({
	scratch,
	catalogOnly = false,
	smokeScript = process.env.PANCODE_CAPTURE_SMOKE_HOME,
	modelMapPath = process.env.PANCODE_CAPTURE_MODEL_MAP,
} = {}) {
	const aliasToReal = catalogOnly ? new Map() : readModelMap(modelMapPath);
	const smokeDir = resolve(scratch, "_smoke-home");
	const upstream = catalogOnly ? null : readScratchGatewayConfig(smokeDir, smokeScript);
	const upstreamUrl = upstream && new URL(upstream.url);
	if (upstreamUrl && !["127.0.0.1", "[::1]"].includes(upstreamUrl.hostname)) {
		throw new Error("Capture inference requires a loopback gateway. No request was sent.");
	}
	const client = upstreamUrl?.protocol === "https:" ? https : http;

	const realToAlias = [...aliasToReal.entries()].map(([alias, real]) => [real, alias]);

	const server = http.createServer((req, res) => {
		const path = req.url ?? "/";
		if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
			const body = JSON.stringify({
				object: "list",
				data: Object.entries(LOCAL_MODELS).map(([id, info]) => ({
					id,
					object: "model",
					owned_by: "local",
					context_window: info.contextWindow,
				})),
			});
			res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
			res.end(body);
			return;
		}
		if (req.method === "GET" && (path === "/model/info" || path === "/v1/model/info")) {
			const body = JSON.stringify({
				data: Object.entries(LOCAL_MODELS).map(([id, info]) => ({
					model_name: id,
					litellm_params: { model: `openai/${id}`, api_base: "http://127.0.0.1:4000/v1" },
					model_info: {
						id,
						max_input_tokens: info.contextWindow,
						max_output_tokens: 16384,
						supports_function_calling: true,
					},
				})),
			});
			res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
			res.end(body);
			return;
		}
		if (req.method === "GET" && (path === "/health" || path === "/health/liveliness" || path === "/v1/health")) {
			const body = JSON.stringify({ status: "ok" });
			res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
			res.end(body);
			return;
		}

		if (!upstream) {
			res.writeHead(404).end();
			return;
		}

		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			let body = Buffer.concat(chunks);
			if (body.length > 0) {
				try {
					const parsed = JSON.parse(body.toString("utf8"));
					if (parsed && typeof parsed === "object" && typeof parsed.model === "string") {
						const mapped = aliasToReal.get(parsed.model);
						if (mapped) {
							parsed.model = mapped;
							body = Buffer.from(JSON.stringify(parsed), "utf8");
						}
					}
				} catch {
					// Pass non-JSON bodies through unchanged.
				}
			}

			const headers = {
				authorization: `Bearer ${upstream.key}`,
			};
			if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
			if (req.headers.accept) headers.accept = req.headers.accept;
			if (body.length > 0) headers["content-length"] = String(body.length);

			const targetPath = `${upstreamUrl.pathname.replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}`;
			const proxyReq = client.request(
				{
					hostname: upstreamUrl.hostname === "[::1]" ? "::1" : upstreamUrl.hostname,
					port: upstreamUrl.port || (upstreamUrl.protocol === "https:" ? 443 : 80),
					path: targetPath,
					method: req.method,
					headers,
					timeout: 180_000,
				},
				(proxyRes) => {
					const contentType = String(proxyRes.headers["content-type"] ?? "");
					const isStream = contentType.includes("text/event-stream");
					const resHeaders = {};
					if (proxyRes.headers["content-type"]) resHeaders["content-type"] = proxyRes.headers["content-type"];
					if (proxyRes.headers["cache-control"]) resHeaders["cache-control"] = proxyRes.headers["cache-control"];
					if (isStream) {
						res.writeHead(proxyRes.statusCode ?? 200, resHeaders);
						let carry = "";
						const held = { content: "", reasoning_content: "" };
						const emitHeld = () => {
							for (const field of ["reasoning_content", "content"]) {
								if (!held[field]) continue;
								res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { [field]: held[field] } }] })}\n\n`);
								held[field] = "";
							}
						};
						const flushLine = (rawLine) => {
							const line = rewriteRealToAlias(rawLine, realToAlias);
							if (!line.startsWith("data: ") || line.trim() === "data: [DONE]") {
								if (line.trim() === "data: [DONE]") emitHeld();
								res.write(line);
								return;
							}
							try {
								const obj = JSON.parse(line.slice(6));
								const choice = obj?.choices?.[0];
								if (choice?.delta) {
									if (choice.finish_reason) emitHeld();
									// LiteLLM repeats reasoning_content as reasoning; passed on unheld, the copy doubles words in the recording.
									if (typeof choice.delta.reasoning_content === "string") delete choice.delta.reasoning;
									let modified = false;
									let suppressed = true;
									for (const field of ["reasoning_content", "content"]) {
										const val = choice.delta[field];
										if (typeof val !== "string") continue;
										modified = true;
										const combined = held[field] + val;
										const tail = !choice.finish_reason ? combined.match(/([A-Za-z0-9_-]{1,20})$/) : null;
										if (tail) {
											held[field] = tail[1];
											const head = combined.slice(0, -tail[1].length);
											if (head) {
												choice.delta[field] = head;
												suppressed = false;
											} else {
												delete choice.delta[field];
											}
										} else {
											held[field] = "";
											choice.delta[field] = combined;
											suppressed = false;
										}
									}
									if (modified) {
										if (!suppressed || choice.finish_reason || Object.keys(choice.delta).length > 0) {
											res.write(`data: ${JSON.stringify(obj)}\n`);
										}
										return;
									}
								}
							} catch {
								// Non-standard SSE data payload; pass through unchanged.
							}
							res.write(line);
						};
						proxyRes.setEncoding("utf8");
						proxyRes.on("data", (chunk) => {
							const text = carry + chunk;
							const parts = text.split("\n");
							carry = parts.pop() ?? "";
							for (const part of parts) flushLine(`${part}\n`);
						});
						proxyRes.on("end", () => {
							if (carry) flushLine(carry);
							emitHeld();
							res.end();
						});
					} else {
						const resChunks = [];
						proxyRes.on("data", (chunk) => resChunks.push(chunk));
						proxyRes.on("end", () => {
							const raw = Buffer.concat(resChunks).toString("utf8");
							const clean = rewriteRealToAlias(raw, realToAlias);
							const buf = Buffer.from(clean, "utf8");
							resHeaders["content-length"] = String(buf.length);
							res.writeHead(proxyRes.statusCode ?? 200, resHeaders);
							res.end(buf);
						});
					}
				},
			);
			proxyReq.on("error", (err) => {
				if (!res.headersSent) {
					const bodyText = JSON.stringify({ error: { message: `local capture proxy error: ${err.message}` } });
					res.writeHead(502, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(bodyText) });
					res.end(bodyText);
				} else {
					res.end();
				}
			});
			if (body.length > 0) proxyReq.write(body);
			proxyReq.end();
		});
	});

	const listenOn = (port) =>
		new Promise((resolveListen, rejectListen) => {
			const onError = (err) => {
				server.off("listening", onListening);
				rejectListen(err);
			};
			const onListening = () => {
				server.off("error", onError);
				resolveListen();
			};
			server.once("error", onError);
			server.once("listening", onListening);
			server.listen(port, "127.0.0.1");
		});
	try {
		await listenOn(catalogOnly ? 0 : 4000);
	} catch {
		await listenOn(0);
	}
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	const url = `http://127.0.0.1:${port}`;
	const secrets = upstream
		? [upstream.key, upstreamUrl.hostname, upstream.url, ...aliasToReal.values()].filter(Boolean)
		: [];

	return {
		port,
		url,
		secrets,
		close: () => new Promise((done) => server.close(() => done())),
	};
}
