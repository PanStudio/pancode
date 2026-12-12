// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCollector, MAX_BODY_BYTES } from "./collector.mjs";

const DIGITS_ONLY = /^\d+$/u;
const ERROR_HEADERS = Object.freeze({
	"content-type": "application/json; charset=utf-8",
	"x-content-type-options": "nosniff",
	"cache-control": "no-store",
});

export function isLoopbackHost(host) {
	return host === "127.0.0.1" || host === "::1";
}

export function resolveServerConfig(env = process.env) {
	const host = (env.HOST ?? "127.0.0.1").trim();
	if (!isLoopbackHost(host)) {
		throw new Error("Refusing non-loopback HOST; only 127.0.0.1 and ::1 are allowed.");
	}
	const rawPort = (env.PORT ?? "8787").trim();
	if (!DIGITS_ONLY.test(rawPort)) {
		throw new Error("PORT must be an integer between 0 and 65535.");
	}
	const port = Number(rawPort);
	if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
		throw new Error("PORT must be an integer between 0 and 65535.");
	}
	const dbPath = (env.DB_PATH ?? resolve(process.cwd(), "analytics.sqlite")).trim();
	if (dbPath.length === 0) {
		throw new Error("DB_PATH must not be empty.");
	}
	return { host, port, dbPath };
}

function errorResponse(status, error, closeConnection = false) {
	return {
		status,
		headers: closeConnection ? { ...ERROR_HEADERS, connection: "close" } : { ...ERROR_HEADERS },
		body: JSON.stringify({ error }),
	};
}

export function createLocalServer(collector) {
	const server = createServer((req, res) => {
		const method = req.method ?? "GET";
		const url = req.url ?? "/";

		const send = (response, closeSocket = false) => {
			if (res.writableEnded) return;
			res.writeHead(response.status, {
				...response.headers,
				"content-length": String(Buffer.byteLength(response.body, "utf8")),
			});
			res.end(response.body, () => {
				if (closeSocket) req.socket?.destroy();
			});
		};

		if (method !== "POST") {
			req.resume();
			try {
				send(collector.handleRequest({ method, url, headers: req.headers }));
			} catch {
				// Never leak internal details or raw request state to callers.
				send(errorResponse(500, "internal_error"));
			}
			return;
		}

		const declaredLength = req.headers["content-length"];
		if (Array.isArray(declaredLength)) {
			req.resume();
			send(errorResponse(400, "invalid_request", true), true);
			return;
		}
		if (declaredLength !== undefined) {
			if (!DIGITS_ONLY.test(declaredLength)) {
				req.resume();
				send(errorResponse(400, "invalid_request", true), true);
				return;
			}
			if (Number(declaredLength) > MAX_BODY_BYTES) {
				req.resume();
				send(errorResponse(413, "payload_too_large", true), true);
				return;
			}
		}

		const chunks = [];
		let totalBytes = 0;
		let settled = false;

		req.on("data", (chunk) => {
			if (settled) return;
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			totalBytes += buf.byteLength;
			if (totalBytes > MAX_BODY_BYTES) {
				settled = true;
				chunks.length = 0;
				req.resume();
				send(errorResponse(413, "payload_too_large", true), true);
				return;
			}
			chunks.push(buf);
		});

		req.on("end", () => {
			if (settled) return;
			settled = true;
			try {
				const body = Buffer.concat(chunks, totalBytes);
				send(collector.handleRequest({ method, url, headers: req.headers, body }));
			} catch {
				// Never leak internal details or raw request payloads to callers.
				send(errorResponse(500, "internal_error"));
			}
		});

		req.on("error", () => {
			settled = true;
			chunks.length = 0;
		});
	});

	server.requestTimeout = 5_000;
	server.headersTimeout = 5_000;
	server.keepAliveTimeout = 5_000;
	return server;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const config = resolveServerConfig();
	const collector = createCollector({ dbPath: config.dbPath });
	const server = createLocalServer(collector);
	let closing = false;

	const shutdown = () => {
		if (closing) return;
		closing = true;
		server.close(() => {
			collector.close();
		});
	};

	process.once("SIGINT", shutdown);
	process.once("SIGTERM", shutdown);
	server.listen(config.port, config.host);
}
