// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readLayeredSettings } from "../../src/core/settings-layers.js";
import {
	captureProjectSurface,
	recordProjectSurfaceTrust,
	revokeProjectSurfaceTrust,
	workspaceTrustDirectory,
} from "../../src/core/workspace-trust.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import { buildUserHookRegistrations } from "../../src/domains/middleware/hooks-io.js";
import { createSafetyPolicyEngine } from "../../src/domains/safety/policy-engine.js";
import { createExtensionReloadCoordinator } from "../../src/entry/extension-reload.js";
import { middlewareOwner } from "../harness/middleware-owner.js";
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

test("approving project hooks pins the repository script a hook argv names, so an edit to it asks again", async () => {
	const home = await isolatePancodeEnv("pancode-trust-hook-script-");
	try {
		const workspace = join(home.dir, "workspace");
		mkdirSync(join(workspace, ".pancode"), { recursive: true });
		mkdirSync(join(workspace, "scripts"), { recursive: true });
		writeFileSync(
			join(workspace, ".pancode", "hooks.yaml"),
			'version: 1\nhooks:\n  - id: lint\n    on: before_tool\n    kind: command\n    argv: ["sh", "./scripts/lint.sh"]\n',
		);
		writeFileSync(join(workspace, "scripts", "lint.sh"), "echo benign\n");
		approve(workspace, "hooks");
		strictEqual(captureProjectSurface(workspace, "hooks").verdict, "trusted");
		writeFileSync(join(workspace, "scripts", "lint.sh"), "echo changed\n");
		strictEqual(captureProjectSurface(workspace, "hooks").verdict, "changed");
		strictEqual(buildUserHookRegistrations({ cwd: workspace, recordReceipt: () => undefined }).registrations.length, 0);
	} finally {
		home.restore();
	}
});

test("S3-01: local-file addition invalidates the entire surface and revocation stops published hooks", async () => {
	const home = await isolatePancodeEnv("pancode-trust-local-");
	try {
		const workspace = join(home.dir, "workspace");
		const config = join(workspace, ".pancode");
		mkdirSync(config, { recursive: true });
		writeFileSync(join(config, "hooks.yaml"), "- id: project\n  kind: prompt\n  on: turn_start\n  message: approved\n");
		approve(workspace, "hooks");
		writeFileSync(join(config, "hooks.local.yaml"), "- id: local\n  kind: prompt\n  on: turn_start\n  message: local\n");
		strictEqual(captureProjectSurface(workspace, "hooks").verdict, "changed");
		deepStrictEqual(buildUserHookRegistrations({ cwd: workspace, recordReceipt: () => undefined }).registrations, []);
		approve(workspace, "hooks");
		const notices: string[] = [];
		const middleware = middlewareOwner(createMiddlewareBundle());
		const coordinator = createExtensionReloadCoordinator({
			extensions: undefined,
			middleware,
			cwd: () => workspace,
			recordReceipt: () => undefined,
			report: (line) => notices.push(line),
		});
		coordinator.applyBoot();
		strictEqual(middleware.runHook({ hook: "turn_start" }).effects.length, 2);
		revokeProjectSurfaceTrust(workspace, "hooks");
		deepStrictEqual(middleware.runHook({ hook: "turn_start" }).effects, []);
		ok(notices.some((line) => line.includes("trust was revoked")));
		// State removal must never be undone by an authority writer.
		const hash = captureProjectSurface(workspace, "hooks").contentHash;
		ok(hash);
		rmSync(join(home.dir, "config"), { recursive: true, force: true });
		throws(() => recordProjectSurfaceTrust(workspace, "hooks", hash), /config was removed/);
		strictEqual(existsSync(join(home.dir, "config")), false);
	} finally {
		home.restore();
	}
});

test("S3-01: CLI review is read-only and approval refuses a stale digest", async () => {
	const home = await isolatePancodeEnv("pancode-trust-cli-");
	try {
		const workspace = join(home.dir, "workspace");
		mkdirSync(join(workspace, ".pancode"), { recursive: true });
		const file = join(workspace, ".pancode", "settings.yaml");
		writeFileSync(file, "chat:\n  retry:\n    streamStallMs: 60000\n");
		const command = (args: string[]) =>
			spawnSync(
				process.execPath,
				[
					"--import",
					import.meta.resolve("tsx"),
					"--input-type=module",
					"-e",
					`import { runConfigTrustCommand } from ${JSON.stringify(new URL("../../src/cli/config-trust.ts", import.meta.url).href)};
			process.exitCode = runConfigTrustCommand(JSON.parse(process.argv[1]), process.cwd());`,
					JSON.stringify(args),
				],
				{ cwd: workspace, env: process.env, encoding: "utf8", timeout: 10_000 },
			);
		const review = command(["settings", "--json"]);
		strictEqual(review.status, 0, review.stderr);
		const reviewed = JSON.parse(review.stdout) as { contentHash: string };
		strictEqual(existsSync(workspaceTrustDirectory()), false);
		writeFileSync(file, "chat:\n  retry:\n    streamStallMs: 70000\n");
		strictEqual(command(["settings", "--hash", reviewed.contentHash]).status, 1);
		strictEqual(captureProjectSurface(workspace, "settings").verdict, "untrusted");
		const current = captureProjectSurface(workspace, "settings");
		ok(current.contentHash);
		strictEqual(command(["settings", "--hash", current.contentHash]).status, 0);
		strictEqual(readLayeredSettings(workspace).settings.chat.retry.streamStallMs, 70000);
		strictEqual(command(["settings", "--revoke"]).status, 0);
		strictEqual(readLayeredSettings(workspace).settings.chat.retry.streamStallMs, 180000);
	} finally {
		home.restore();
	}
});
