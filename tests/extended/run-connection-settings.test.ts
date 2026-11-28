// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { strictEqual } from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { explicitConnectionMissing } from "../../src/cli/run.js";
import { settingsPath } from "../../src/core/config.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../../src/core/workspace-trust.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

test("explicit run target uses project layers and leaves malformed user settings to the strict boot gate", async () => {
	const scratch = await isolatePancodeEnv("pancode-run-target-layers-");
	const originalCwd = process.cwd();
	try {
		const repo = join(scratch.dir, "repo");
		mkdirSync(join(repo, ".pancode"), { recursive: true });
		mkdirSync(join(scratch.dir, "config"), { recursive: true });
		writeFileSync(settingsPath(), "version: 2\n");
		process.chdir(repo);
		strictEqual(explicitConnectionMissing("project-route"), true);
		writeFileSync(
			join(repo, ".pancode", "settings.local.yaml"),
			"version: 2\nconnections:\n  - id: project-route\n    runtime: openai-compat\n    url: http://127.0.0.1:1/v1\n    defaultModel: fixture\n",
		);
		const trustedSettings = captureProjectSurface(repo, "settings");
		recordProjectSurfaceTrust(repo, "settings", trustedSettings.contentHash as string);
		strictEqual(explicitConnectionMissing("project-route"), false);
		strictEqual(explicitConnectionMissing("typo-route"), true);
		writeFileSync(settingsPath(), "version: [unterminated\n");
		strictEqual(
			explicitConnectionMissing("typo-route"),
			false,
			"invalid settings must not become a misleading target error",
		);
	} finally {
		process.chdir(originalCwd);
		scratch.restore();
	}
});
