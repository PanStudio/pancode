// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readLayeredSettings } from "../../src/core/settings-layers.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../../src/core/workspace-trust.js";
import { buildUserHookRegistrations } from "../../src/domains/middleware/hooks-io.js";
import { createSafetyPolicyEngine } from "../../src/domains/safety/policy-engine.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

function approve(workspace: string, surface: "safety" | "hooks" | "settings"): string {
	const snapshot = captureProjectSurface(workspace, surface);
	ok(snapshot.contentHash);
	recordProjectSurfaceTrust(workspace, surface, snapshot.contentHash);
	return snapshot.contentHash;
}

test("S3-01: approved safety, settings, and hooks take effect, and changed bytes restore defaults", async () => {
	const home = await isolatePancodeEnv("pancode-trust-cycle-");
	try {
		const workspace = join(home.dir, "workspace");
		const config = join(workspace, ".pancode");
		mkdirSync(config, { recursive: true });
		writeFileSync(join(config, "safety.yaml"), "version: 1\ndisableDefaultPathPolicy: true\n");
		writeFileSync(join(config, "settings.yaml"), "chat:\n  retry:\n    streamStallMs: 60000\n");
		writeFileSync(
			join(config, "hooks.yaml"),
			JSON.stringify([
				{ id: "trusted-command", kind: "command", on: "before_tool", argv: [process.execPath, "-e", "process.exit(0)"] },
			]),
		);
		const readEnv = () => createSafetyPolicyEngine({ cwd: workspace }).evaluate({ tool: "read", args: { path: ".env" } });
		strictEqual(readEnv().kind, "block");
		for (const surface of ["safety", "settings", "hooks"] as const) approve(workspace, surface);
		strictEqual(readEnv().kind, "allow");
		strictEqual(readLayeredSettings(workspace).settings.chat.retry.streamStallMs, 60000);
		const hooks = buildUserHookRegistrations({ cwd: workspace, recordReceipt: () => undefined });
		strictEqual(hooks.registrations.length, 1);
		// Even a comment change needs fresh consent. No parser normalization can
		// silently give different source bytes a previous approval.
		for (const surface of ["safety", "settings", "hooks"] as const) {
			const file = join(config, `${surface}.yaml`);
			writeFileSync(file, `${readFileSync(file, "utf8")}\n# changed\n`);
			strictEqual(captureProjectSurface(workspace, surface).verdict, "changed");
		}
		strictEqual(readEnv().kind, "block");
		strictEqual(readLayeredSettings(workspace).settings.chat.retry.streamStallMs, 180000);
		deepStrictEqual(buildUserHookRegistrations({ cwd: workspace, recordReceipt: () => undefined }).registrations, []);
		deepStrictEqual(hooks.registrations[0]?.evaluate({ hook: "before_tool", toolName: "read" }), []);
	} finally {
		home.restore();
	}
});
