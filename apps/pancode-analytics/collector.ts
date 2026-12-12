// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { closeSync, constants, fchmodSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isMeasurementDay, isProductMeasurement, type ProductMeasurement } from "../../src/core/product-analytics.ts";

export const MAX_BODY_BYTES = 1024;
// Before live use, add noise and rate limiting: forged receipts can lift a small group above the threshold.
// A fronting proxy sees the IP address. Disclose this on the privacy page.
// Every send needs a hard time limit.
const MIN_PUBLISHED_COUNT = 20;
const DIMENSIONS = ["version", "platform", "arch"] as const;

interface CollectorRequest {
	method: string;
	url: string;
	headers?: Readonly<Record<string, string | string[] | undefined>>;
	body?: string | Uint8Array;
}

function json(status: number, payload: object, headers: Record<string, string> = {}) {
	return {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
		body: JSON.stringify(payload),
	};
}

export function createCollector({ dbPath = ":memory:", now = () => new Date() } = {}) {
	if (dbPath !== ":memory:") {
		const fd = openSync(dbPath, constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600);
		try {
			fchmodSync(fd, 0o600);
		} finally {
			closeSync(fd);
		}
	}
	const db = new DatabaseSync(dbPath);
	db.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA busy_timeout = 5000;
		CREATE TABLE IF NOT EXISTS seen_nonces (
			day TEXT NOT NULL, nonce TEXT NOT NULL, PRIMARY KEY (day, nonce)
		) WITHOUT ROWID;
		CREATE TABLE IF NOT EXISTS daily_counts (
			day TEXT NOT NULL, dimension TEXT NOT NULL, value TEXT NOT NULL, count INTEGER NOT NULL,
			PRIMARY KEY (day, dimension, value)
		) WITHOUT ROWID;
	`);
	const expire = db.prepare("DELETE FROM seen_nonces WHERE day < ?");
	const claim = db.prepare("INSERT OR IGNORE INTO seen_nonces (day, nonce) VALUES (?, ?)");
	const increment = db.prepare(`
		INSERT INTO daily_counts (day, dimension, value, count) VALUES (?, ?, ?, 1)
		ON CONFLICT(day, dimension, value) DO UPDATE SET count = count + 1
	`);
	const select = db.prepare("SELECT value, count FROM daily_counts WHERE day = ? AND dimension = ? ORDER BY value");

	function record(receipt: ProductMeasurement) {
		const { day, nonce, event } = receipt;
		db.exec("BEGIN IMMEDIATE");
		try {
			if (claim.run(day, nonce).changes === 1) {
				increment.run(day, "event", event);
				if (event === "active") {
					for (const dimension of DIMENSIONS) increment.run(day, dimension, receipt[dimension]);
				}
			}
			db.exec("COMMIT");
		} catch (error) {
			if (db.isTransaction) db.exec("ROLLBACK");
			throw error;
		}
	}

	function snapshot(day: string) {
		const publishable = (row: { [name: string]: unknown }) => Number(row.count) >= MIN_PUBLISHED_COUNT;
		const counts = Object.fromEntries(
			select
				.all(day, "event")
				.filter(publishable)
				.map((row) => [row.value, row.count]),
		);
		const activeBy: Record<string, Record<string, number>> = {};
		if (counts.active !== undefined) {
			for (const dimension of DIMENSIONS) {
				const rows = select.all(day, dimension);
				// Publishing the other cells would reveal a suppressed cell by subtraction from the total.
				if (rows.length > 0 && rows.every(publishable)) {
					activeBy[dimension] = Object.fromEntries(rows.map((row) => [String(row.value), Number(row.count)]));
				}
			}
		}
		return json(200, { v: 1, day, counts, activeBy }, { "cache-control": "public, max-age=86400, immutable" });
	}

	function handleRequest({ method, url, headers = {}, body }: CollectorRequest) {
		const today = now().toISOString().slice(0, 10);
		expire.run(today);
		const path = url.split("?", 1)[0];
		if (path === "/v1/stats") {
			if (method !== "GET") return json(405, { error: "method_not_allowed" }, { allow: "GET" });
			const day = /^\/v1\/stats\?day=(\d{4}-\d{2}-\d{2})$/u.exec(url)?.[1];
			if (!isMeasurementDay(day)) return json(400, { error: "invalid_day" });
			return day < today ? snapshot(day) : json(404, { error: "day_not_completed" });
		}
		if (path !== "/v1/measure") return json(404, { error: "not_found" });
		if (method !== "POST") return json(405, { error: "method_not_allowed" }, { allow: "POST" });
		if (url !== path) return json(400, { error: "invalid_request" });
		const type = headers["content-type"];
		if (typeof type !== "string" || type.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
			return json(415, { error: "unsupported_media_type" });
		if (!body) return json(400, { error: "invalid_json" });
		if (Buffer.byteLength(body) > MAX_BODY_BYTES) return json(413, { error: "payload_too_large" });
		let receipt: unknown;
		try {
			receipt = JSON.parse(typeof body === "string" ? body : new TextDecoder("utf-8", { fatal: true }).decode(body));
		} catch {
			return json(400, { error: "invalid_json" });
		}
		if (!isProductMeasurement(receipt) || receipt.day !== today) return json(400, { error: "invalid_measurement" });
		record(receipt);
		return json(202, { ok: true });
	}

	return { handleRequest, close: () => db.close() };
}
