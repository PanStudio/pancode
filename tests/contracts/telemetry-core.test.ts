// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readBuildStamp } from "../../src/core/build-info.js";
import { readPancodeVersion } from "../../src/core/package-root.js";
import { telemetryBundlePath, telemetryRunDirectory } from "../../src/core/telemetry/paths.js";
import { pancodeCacheDir } from "../../src/core/xdg.js";
import { createRouteHistoryFold, routeSettledLabel } from "../../src/domains/telemetry/index.js";
import { redactTelemetryValue } from "../../src/domains/telemetry/objects.js";
import { createRedactionTally } from "../../src/lib/secrets/redact.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

describe("telemetry apikey envvar name", () => {
	it("a settings snapshot keeps the apiKeyEnvVar name and still withholds credential values", () => {
		const out = redactTelemetryValue(
			{
				connections: [
					{
						id: "proxy",
						auth: { apiKeyEnvVar: "OPENAI_API_KEY", apiKey: "plain-words-passphrase" },
						headers: { Authorization: "Bearer abc" },
					},
				],
			},
			createRedactionTally(),
			true,
		);
		const c = out.connections[0];
		strictEqual(c?.auth.apiKeyEnvVar, "OPENAI_API_KEY");
		ok(c?.auth.apiKey.startsWith("[redacted:"));
		strictEqual(c?.headers.Authorization, "[redacted:headers]");
	});
});

describe("route history", () => {
	it("a run stopped for a permission is labeled permission_required, not a generic failure", () => {
		strictEqual(
			routeSettledLabel({ outcome: "failed", outcomeDetail: "permission_required; tool=bash" }),
			"permission_required",
		);
		strictEqual(routeSettledLabel({ outcome: "failed", outcomeDetail: "tool crashed" }), "failure");
	});

	it("the fold takes a sealed run from the cache file only when that file was written for its own state dir", async (t) => {
		const home = await isolatePancodeEnv("pancode-route-history-cache-");
		t.after(() => home.restore());
		const stateDir = join(home.dir, "state");
		const runDir = telemetryRunDirectory(stateDir, "run_cached");
		mkdirSync(runDir, { recursive: true });
		writeFileSync(telemetryBundlePath(runDir), "{}");
		const statKey = (path: string): string => {
			const stats = lstatSync(path);
			return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
		};
		const cached = {
			key: `${statKey(runDir)}|${statKey(telemetryBundlePath(runDir))}`,
			paths: [],
			run: { runId: "run_cached", digest: "d1", sealVerified: true, facts: { endedAt: "2026-12-01T00:00:00.000Z" } },
		};
		const writeCache = (writtenFor: string): void =>
			writeFileSync(
				join(pancodeCacheDir(), "route-history.json"),
				JSON.stringify({
					format: 3,
					build: JSON.stringify([readPancodeVersion(), readBuildStamp() ?? null]),
					stateDir: writtenFor,
					runs: { run_cached: cached },
				}),
			);
		writeCache(stateDir);
		deepStrictEqual(
			createRouteHistoryFold({ stateDir })
				.read()
				.runs.map((run) => run.runId),
			["run_cached"],
		);
		writeCache(join(home.dir, "another-state"));
		deepStrictEqual(createRouteHistoryFold({ stateDir }).read().runs, []);
	});
});
