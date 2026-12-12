// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { DatabaseSync } from "node:sqlite";
import { isProductMeasurement } from "../../src/core/product-analytics.ts";

export const MAX_BODY_BYTES = 1024;
export const MIN_PUBLISHED_COUNT = 20;

const MAX_URL_LENGTH = 256;
const UTC_DAY = /^\d{4}-\d{2}-\d{2}$/u;
const DIGITS_ONLY = /^\d+$/u;
const ACTIVE_DIMENSIONS = ["version", "platform", "arch"];
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

const BASE_HEADERS = Object.freeze({
	"content-type": "application/json; charset=utf-8",
	"x-content-type-options": "nosniff",
	"cache-control": "no-store",
});

function jsonResponse(status, payload, extraHeaders) {
	return {
		status,
		headers: extraHeaders ? { ...BASE_HEADERS, ...extraHeaders } : { ...BASE_HEADERS },
		body: JSON.stringify(payload),
	};
}

function isValidUtcDay(value) {
	return (
		typeof value === "string" &&
		UTC_DAY.test(value) &&
		Number.isFinite(Date.parse(value)) &&
		new Date(value).toISOString().slice(0, 10) === value
	);
}

function resolveUtcDay(now) {
	const raw = now();
	const ms = raw instanceof Date ? raw.getTime() : raw;
	if (typeof ms !== "number" || !Number.isFinite(ms)) {
		throw new RangeError("Collector clock must return a valid Date or finite epoch milliseconds.");
	}
	return new Date(ms).toISOString().slice(0, 10);
}

function readSingleHeader(headers, targetName) {
	if (headers === undefined || headers === null || typeof headers !== "object") {
		return { present: false, ambiguous: false, value: undefined };
	}
	let found;
	let count = 0;
	for (const [key, rawValue] of Object.entries(headers)) {
		if (key.toLowerCase() !== targetName || rawValue === undefined) continue;
		if (Array.isArray(rawValue)) {
			if (rawValue.length === 0) continue;
			if (rawValue.length > 1 || count > 0) return { present: true, ambiguous: true, value: undefined };
			found = rawValue[0];
			count = 1;
		} else {
			if (count > 0) return { present: true, ambiguous: true, value: undefined };
			found = rawValue;
			count = 1;
		}
	}
	if (count === 0) return { present: false, ambiguous: false, value: undefined };
	if (typeof found !== "string") return { present: true, ambiguous: true, value: undefined };
	return { present: true, ambiguous: false, value: found };
}

function hasUnsafeUrlChars(url) {
	for (let i = 0; i < url.length; i++) {
		const code = url.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function parseRequestTarget(url) {
	if (
		typeof url !== "string" ||
		url.length === 0 ||
		url.length > MAX_URL_LENGTH ||
		!url.startsWith("/") ||
		url.startsWith("//") ||
		url.includes("#") ||
		hasUnsafeUrlChars(url)
	) {
		return null;
	}
	try {
		const parsed = new URL(url, "http://localhost");
		if (parsed.origin !== "http://localhost") return null;
		return parsed;
	} catch {
		// Malformed request targets are rejected as 400 without echoing input.
		return null;
	}
}

export function createCollector(options = {}) {
	const dbPath = options.dbPath ?? ":memory:";
	const now = options.now ?? (() => new Date());

	const db = new DatabaseSync(dbPath);
	db.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA synchronous = NORMAL;
		PRAGMA busy_timeout = 5000;

		CREATE TABLE IF NOT EXISTS seen_nonces (
			day TEXT NOT NULL,
			nonce TEXT NOT NULL,
			PRIMARY KEY (day, nonce)
		) WITHOUT ROWID;

		CREATE TABLE IF NOT EXISTS daily_totals (
			day TEXT PRIMARY KEY,
			install INTEGER NOT NULL DEFAULT 0,
			upgrade INTEGER NOT NULL DEFAULT 0,
			active INTEGER NOT NULL DEFAULT 0
		) WITHOUT ROWID;

		CREATE TABLE IF NOT EXISTS daily_active_dimensions (
			day TEXT NOT NULL,
			dimension TEXT NOT NULL CHECK (dimension IN ('version', 'platform', 'arch')),
			value TEXT NOT NULL,
			count INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (day, dimension, value)
		) WITHOUT ROWID;
	`);

	const deleteNonCurrentNonces = db.prepare("DELETE FROM seen_nonces WHERE day <> ?");
	const hasPastNonces = db.prepare("SELECT 1 FROM seen_nonces WHERE day < ? LIMIT 1");
	const deletePastNonces = db.prepare("DELETE FROM seen_nonces WHERE day < ?");
	const insertNonce = db.prepare("INSERT OR IGNORE INTO seen_nonces (day, nonce) VALUES (?, ?)");
	const incrementInstall = db.prepare(`
		INSERT INTO daily_totals (day, install, upgrade, active) VALUES (?, 1, 0, 0)
		ON CONFLICT(day) DO UPDATE SET install = daily_totals.install + 1
	`);
	const incrementUpgrade = db.prepare(`
		INSERT INTO daily_totals (day, install, upgrade, active) VALUES (?, 0, 1, 0)
		ON CONFLICT(day) DO UPDATE SET upgrade = daily_totals.upgrade + 1
	`);
	const incrementActive = db.prepare(`
		INSERT INTO daily_totals (day, install, upgrade, active) VALUES (?, 0, 0, 1)
		ON CONFLICT(day) DO UPDATE SET active = daily_totals.active + 1
	`);
	const incrementActiveDimension = db.prepare(`
		INSERT INTO daily_active_dimensions (day, dimension, value, count) VALUES (?, ?, ?, 1)
		ON CONFLICT(day, dimension, value) DO UPDATE SET count = daily_active_dimensions.count + 1
	`);
	const selectTotals = db.prepare("SELECT install, upgrade, active FROM daily_totals WHERE day = ?");
	const selectDimension = db.prepare(
		"SELECT value, count FROM daily_active_dimensions WHERE day = ? AND dimension = ? ORDER BY value ASC",
	);

	function recordMeasurement(today, measurement) {
		db.exec("BEGIN IMMEDIATE");
		try {
			deleteNonCurrentNonces.run(today);
			const inserted = insertNonce.run(today, measurement.nonce);
			if (Number(inserted.changes) === 1) {
				if (measurement.event === "install") {
					incrementInstall.run(today);
				} else if (measurement.event === "upgrade") {
					incrementUpgrade.run(today);
				} else {
					incrementActive.run(today);
					incrementActiveDimension.run(today, "version", measurement.version);
					incrementActiveDimension.run(today, "platform", measurement.platform);
					incrementActiveDimension.run(today, "arch", measurement.arch);
				}
			}
			db.exec("COMMIT");
		} catch (error) {
			try {
				db.exec("ROLLBACK");
			} catch {
				// SQLite may already have rolled back the active transaction on failure.
			}
			throw error;
		}
	}

	function handleMeasure(request) {
		if (request.method !== "POST") {
			return jsonResponse(405, { error: "method_not_allowed" }, { allow: "POST" });
		}
		if (request.url.includes("?")) {
			return jsonResponse(400, { error: "invalid_request" });
		}

		const contentType = readSingleHeader(request.headers, "content-type");
		if (contentType.ambiguous) {
			return jsonResponse(415, { error: "unsupported_media_type" });
		}
		if (contentType.present) {
			const mediaType = contentType.value.split(";", 1)[0].trim().toLowerCase();
			if (mediaType !== "application/json") {
				return jsonResponse(415, { error: "unsupported_media_type" });
			}
		}

		const contentLength = readSingleHeader(request.headers, "content-length");
		if (contentLength.ambiguous) {
			return jsonResponse(400, { error: "invalid_request" });
		}
		if (contentLength.present) {
			if (!DIGITS_ONLY.test(contentLength.value)) {
				return jsonResponse(400, { error: "invalid_request" });
			}
			if (Number(contentLength.value) > MAX_BODY_BYTES) {
				return jsonResponse(413, { error: "payload_too_large" });
			}
		}

		let rawText;
		if (request.body === undefined) {
			return jsonResponse(400, { error: "invalid_json" });
		}
		if (request.body instanceof Uint8Array) {
			if (request.body.byteLength > MAX_BODY_BYTES) {
				return jsonResponse(413, { error: "payload_too_large" });
			}
			try {
				rawText = utf8Decoder.decode(request.body);
			} catch {
				// Invalid UTF-8 sequences are rejected without logging or echoing raw bytes.
				return jsonResponse(400, { error: "invalid_json" });
			}
		} else if (typeof request.body === "string") {
			if (Buffer.byteLength(request.body, "utf8") > MAX_BODY_BYTES) {
				return jsonResponse(413, { error: "payload_too_large" });
			}
			rawText = request.body;
		} else {
			return jsonResponse(400, { error: "invalid_request" });
		}

		let payload;
		try {
			payload = JSON.parse(rawText);
		} catch {
			// Invalid JSON is rejected without logging or echoing raw input.
			return jsonResponse(400, { error: "invalid_json" });
		}

		if (!isProductMeasurement(payload)) {
			return jsonResponse(400, { error: "invalid_measurement" });
		}

		const today = resolveUtcDay(now);
		if (payload.day !== today) {
			return jsonResponse(400, { error: "day_not_current" });
		}

		recordMeasurement(today, payload);
		return jsonResponse(202, { ok: true });
	}

	function handleStats(request, parsedUrl) {
		if (request.method !== "GET") {
			return jsonResponse(405, { error: "method_not_allowed" }, { allow: "GET" });
		}

		const queryIndex = request.url.indexOf("?");
		if (queryIndex === -1) {
			return jsonResponse(400, { error: "invalid_query" });
		}
		const rawQuery = request.url.slice(queryIndex + 1);
		if (rawQuery.length === 0 || rawQuery.includes("&")) {
			return jsonResponse(400, { error: "invalid_query" });
		}
		const params = [...parsedUrl.searchParams.entries()];
		if (params.length !== 1 || params[0][0] !== "day") {
			return jsonResponse(400, { error: "invalid_query" });
		}

		const day = params[0][1];
		if (!isValidUtcDay(day)) {
			return jsonResponse(400, { error: "invalid_day" });
		}

		const today = resolveUtcDay(now);
		if (hasPastNonces.get(today) !== undefined) {
			deletePastNonces.run(today);
		}
		if (day >= today) {
			return jsonResponse(404, { error: "day_not_completed" });
		}

		const counts = {};
		const activeBy = {};

		db.exec("BEGIN");
		try {
			const totals = selectTotals.get(day);
			if (totals !== undefined) {
				const install = Number(totals.install);
				const upgrade = Number(totals.upgrade);
				const active = Number(totals.active);
				if (install >= MIN_PUBLISHED_COUNT) counts.install = install;
				if (upgrade >= MIN_PUBLISHED_COUNT) counts.upgrade = upgrade;
				if (active >= MIN_PUBLISHED_COUNT) {
					counts.active = active;
					for (const dimension of ACTIVE_DIMENSIONS) {
						const rows = selectDimension.all(day, dimension);
						if (rows.length === 0) continue;
						let publishBreakdown = true;
						for (const row of rows) {
							if (Number(row.count) < MIN_PUBLISHED_COUNT) {
								publishBreakdown = false;
								break;
							}
						}
						if (!publishBreakdown) continue;
						const breakdown = {};
						for (const row of rows) {
							breakdown[String(row.value)] = Number(row.count);
						}
						activeBy[dimension] = breakdown;
					}
				}
			}
			db.exec("COMMIT");
		} catch (error) {
			try {
				db.exec("ROLLBACK");
			} catch {
				// SQLite may already have rolled back the read transaction on failure.
			}
			throw error;
		}

		return jsonResponse(200, { v: 1, day, counts, activeBy }, { "cache-control": "public, max-age=86400, immutable" });
	}

	function handleRequest(request) {
		if (request === null || typeof request !== "object" || typeof request.method !== "string") {
			return jsonResponse(400, { error: "invalid_request" });
		}
		const parsedUrl = parseRequestTarget(request.url);
		if (parsedUrl === null) {
			return jsonResponse(400, { error: "invalid_request" });
		}
		if (parsedUrl.pathname === "/v1/measure") {
			return handleMeasure(request);
		}
		if (parsedUrl.pathname === "/v1/stats") {
			return handleStats(request, parsedUrl);
		}
		return jsonResponse(404, { error: "not_found" });
	}

	function close() {
		db.close();
	}

	return { handleRequest, close };
}
