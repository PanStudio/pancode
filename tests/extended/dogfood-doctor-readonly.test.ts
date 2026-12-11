// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { openAuthStorage } from "../../src/domains/providers/auth/index.js";

const SOURCE_CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
const FAKE_KEY = "dogfood-contract-key-not-a-real-credential";
const MODEL = "fixture/model";

function inventory(root: string): unknown[] {
	return readdirSync(root, { recursive: true, withFileTypes: true })
		.map((entry) => {
			const path = join(entry.parentPath, entry.name);
			const stats = statSync(path);
			return {
				path: path.slice(root.length + 1),
				mode: stats.mode & 0o777,
				...(entry.isFile()
					? { sha256: createHash("sha256").update(readFileSync(path)).digest("hex"), mtime: stats.mtimeMs }
					: {}),
			};
		})
		.sort((left, right) => left.path.localeCompare(right.path));
}

function doctor(root: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		execFile(
			process.execPath,
			[SOURCE_CLI, "doctor", ...args],
			{
				cwd: root,
				timeout: 30_000,
				env: {
					...process.env,
					PANCODE_HOME: root,
					PANCODE_CONFIG_DIR: join(root, "config"),
					PANCODE_DATA_DIR: join(root, "data"),
					PANCODE_STATE_DIR: join(root, "state"),
					PANCODE_CACHE_DIR: join(root, "cache"),
					DOGFOOD_DOCTOR_KEY: FAKE_KEY,
				},
			},
			(error, stdout, stderr) => {
				if (!error) resolve({ code: 0, stdout, stderr });
				else if (typeof error.code === "number" && !error.killed) resolve({ code: error.code, stdout, stderr });
				else reject(error);
			},
		);
	});
}

describe("contracts/DOG-001 doctor credential reads", () => {
	let root: string;
	let path: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pancode-dogfood-doctor-"));
		path = join(root, "config", "credentials.yaml");
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	for (const stored of [false, true]) {
		it(`repeated text/JSON doctor preserves the home with ${stored ? "existing" : "missing"} credentials`, async () => {
			const requests: string[] = [];
			const server = createServer((request, response) => {
				requests.push(`${request.method} ${request.url}`);
				response.setHeader("content-type", "application/json");
				if (request.method === "GET" && request.url === "/health/liveliness") {
					response.end("{}");
				} else if (
					request.method === "GET" &&
					request.url === "/v1/models" &&
					request.headers.authorization === `Bearer ${FAKE_KEY}`
				) {
					response.end(JSON.stringify({ data: [{ id: MODEL }] }));
				} else if (
					request.method === "GET" &&
					request.url === "/v1/model/info" &&
					request.headers.authorization === `Bearer ${FAKE_KEY}`
				) {
					response.end(JSON.stringify({ data: [{ model_name: MODEL, model_info: { mode: "chat" } }] }));
				} else {
					response.writeHead(403);
					response.end("{}");
				}
			});
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			try {
				for (const role of ["config", "data", "state", "cache"]) {
					mkdirSync(join(root, role), { mode: 0o700 });
				}
				writeFileSync(
					join(root, "config", "settings.yaml"),
					[
						"version: 2",
						"connections:",
						"  - id: fixture",
						"    runtime: litellm",
						`    url: http://127.0.0.1:${(server.address() as AddressInfo).port}`,
						"    auth:",
						stored ? "      apiKeyRef: fixture" : "      apiKeyEnvVar: DOGFOOD_DOCTOR_KEY",
						`    defaultModel: ${MODEL}`,
						"chat:",
						"  connection: fixture",
						`  model: ${MODEL}`,
						"  prewarm: false",
						"",
					].join("\n"),
					{ mode: 0o600 },
				);
				if (stored) {
					const storage = openAuthStorage(path);
					storage.setApiKey("fixture", FAKE_KEY);
					storage.setApiKey("other-provider", "unrelated-synthetic-key");
				}
				const before = inventory(root);
				for (const args of [["--verbose"], ["--json"], ["--verbose"], ["--json"]]) {
					const result = await doctor(root, args);
					strictEqual(result.code, 1, "uninitialized state metadata remains a reported problem");
					strictEqual(result.stderr, "");
					deepStrictEqual(inventory(root), before, "doctor without --fix must leave the home unchanged");
					if (args.includes("--json")) {
						const report = JSON.parse(result.stdout) as {
							findings: Array<{ name: string; ok: boolean; detail: string }>;
						};
						const credential = report.findings.find((finding) => finding.name === "credentials");
						strictEqual(credential?.ok, true);
						match(
							credential?.detail ?? "",
							stored ? /^600$/ : /^none saved; save a key with `pancode auth login <connection>`$/,
						);
						const model = report.findings.find((finding) => finding.name === "model fixture");
						strictEqual(model?.ok, true);
						match(model?.detail ?? "", /found in live list from /);
					} else {
						match(result.stdout, stored ? /OK\s+credentials\s+600/ : /OK\s+credentials\s+none saved; /);
						match(result.stdout, /OK\s+model fixture\s+.*found in live list from /);
					}
				}
				strictEqual(requests.filter((request) => request === "GET /v1/model/info").length, 4);
				ok(
					requests.every((request) => request.startsWith("GET ")),
					"diagnosis never starts inference",
				);
			} finally {
				await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
			}
		});
	}
});
