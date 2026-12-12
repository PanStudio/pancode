// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createServer } from "node:http";
import { createCollector, MAX_BODY_BYTES } from "./collector.ts";

const collector = createCollector({ dbPath: process.env.DB_PATH ?? "analytics.sqlite" });
const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
	const reject = (status, error) => {
		res.writeHead(status, { "content-type": "application/json", connection: "close" });
		res.end(JSON.stringify({ error }));
	};
	try {
		if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) return reject(413, "payload_too_large");
		const chunks = [];
		let size = 0;
		for await (const chunk of req.iterator({ destroyOnReturn: false })) {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) return reject(413, "payload_too_large");
			chunks.push(chunk);
		}
		const result = collector.handleRequest({
			method: req.method,
			url: req.url,
			headers: req.headers,
			body: Buffer.concat(chunks),
		});
		res.writeHead(result.status, result.headers);
		res.end(result.body);
	} catch {
		// Never log or reflect requests, network metadata or database errors.
		if (!res.destroyed && !res.headersSent) reject(500, "internal_error");
	}
});

const shutdown = () => server.close(() => collector.close());
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
server.listen(8787, "127.0.0.1");
