// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { match, ok, strictEqual, throws } from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { parse as parseYaml } from "yaml";
import { settingsPath } from "../../src/core/config.js";
import { installDiagnosticSink } from "../../src/core/diagnostics.js";
import { readLayeredSettings, updateProjectLocalSettings } from "../../src/core/settings-layers.js";
import {
	listUnknownSettingsKeys,
	removeUnknownProjectSettingsKeys,
	removeUnknownSettingsKeys,
} from "../../src/core/settings-repair.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../../src/core/workspace-trust.js";
import { startConfigWatcher } from "../../src/domains/config/watcher.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

function approve(workspace: string): void {
	const snapshot = captureProjectSurface(workspace, "settings");
	ok(snapshot.contentHash);
	recordProjectSurfaceTrust(workspace, "settings", snapshot.contentHash);
}

test("project save writes only the local layer and remains effective on the next read", async () => {
	const home = await isolatePancodeEnv("pancode-project-save-");
	try {
		const workspace = join(home.dir, "workspace");
		mkdirSync(workspace);
		const userFile = join(home.dir, "config", "settings.yaml");
		const teamFile = join(workspace, ".pancode", "settings.yaml");
		const localFile = join(workspace, ".pancode", "settings.local.yaml");
		const saved = updateProjectLocalSettings(workspace, (settings) => {
			settings.chat.retry.streamStallMs = 45000;
		});
		strictEqual(saved.chat.retry.streamStallMs, 45000);
		strictEqual(existsSync(teamFile), false);
		strictEqual(existsSync(userFile), false);
		strictEqual(
			(parseYaml(readFileSync(localFile, "utf8")) as { chat: { retry: { streamStallMs: number } } }).chat.retry
				.streamStallMs,
			45000,
		);
		strictEqual(readLayeredSettings(workspace).settings.chat.retry.streamStallMs, 45000);
	} finally {
		home.restore();
	}
});

test("project save preserves trusted team bytes and unrelated local keys", async () => {
	const home = await isolatePancodeEnv("pancode-project-save-trusted-");
	try {
		const workspace = join(home.dir, "workspace");
		const config = join(workspace, ".pancode");
		mkdirSync(config, { recursive: true });
		const teamFile = join(config, "settings.yaml");
		const localFile = join(config, "settings.local.yaml");
		const teamBytes = "chat:\n  retry:\n    streamStallMs: 30000\n";
		writeFileSync(teamFile, teamBytes);
		writeFileSync(localFile, "interface:\n  terminalProgress: true\n");
		approve(workspace);
		updateProjectLocalSettings(workspace, (settings) => {
			settings.chat.retry.streamStallMs = 45000;
		});
		strictEqual(readFileSync(teamFile, "utf8"), teamBytes);
		match(readFileSync(localFile, "utf8"), /terminalProgress: true/);
		strictEqual(readLayeredSettings(workspace).settings.chat.retry.streamStallMs, 45000);
	} finally {
		home.restore();
	}
});

test("trusted project layers cannot redefine user-owned funding pools", async () => {
	const home = await isolatePancodeEnv("pancode-project-funding-");
	try {
		const workspace = join(home.dir, "workspace");
		const config = join(workspace, ".pancode");
		mkdirSync(config, { recursive: true });
		writeFileSync(
			settingsPath(),
			"funding:\n  seat:\n    scheme: declared\n    fee: { amount: 20, currency: USD, period: month }\n",
		);
		writeFileSync(join(config, "settings.yaml"), "funding:\n  seat:\n    fee: { amount: 0 }\n");
		writeFileSync(join(config, "settings.local.yaml"), "funding:\n  another: { scheme: declared }\n");
		approve(workspace);
		const result = readLayeredSettings(workspace);
		strictEqual(result.settings.funding.seat?.fee?.amount, 20);
		strictEqual(result.settings.funding.another, undefined);
		strictEqual(result.sources["funding.seat.fee.amount"], "user");
		strictEqual(result.issues.filter((issue) => issue.path === "funding").length, 2);
	} finally {
		home.restore();
	}
});

test("project save refuses an untrusted or changed project settings surface", async () => {
	const home = await isolatePancodeEnv("pancode-project-save-untrusted-");
	try {
		const workspace = join(home.dir, "workspace");
		const config = join(workspace, ".pancode");
		mkdirSync(config, { recursive: true });
		const teamFile = join(config, "settings.yaml");
		const localFile = join(config, "settings.local.yaml");
		writeFileSync(teamFile, "chat:\n  retry:\n    streamStallMs: 30000\n");
		const mutate = () =>
			updateProjectLocalSettings(workspace, (settings) => {
				settings.chat.retry.streamStallMs = 45000;
			});
		throws(mutate, /untrusted|review|trust/);
		strictEqual(existsSync(localFile), false);
		approve(workspace);
		writeFileSync(teamFile, "chat:\n  retry:\n    streamStallMs: 35000\n");
		throws(mutate, /changed|review|trust/);
		strictEqual(existsSync(localFile), false);
	} finally {
		home.restore();
	}
});

test("a project save notifies other sessions even when the project settings directory is new", async () => {
	const home = await isolatePancodeEnv("pancode-project-save-watch-");
	try {
		const workspace = join(home.dir, "workspace");
		mkdirSync(workspace);
		let fires = 0;
		const watcher = startConfigWatcher(() => {
			fires += 1;
		}, workspace);
		try {
			updateProjectLocalSettings(workspace, (settings) => {
				settings.chat.retry.streamStallMs = 45000;
			});
			for (let attempt = 0; fires === 0 && attempt < 30; attempt += 1) await delay(20);
			ok(fires > 0, "another session's watcher should see the project save");
		} finally {
			watcher.stop();
		}
	} finally {
		home.restore();
	}
});

test("a watcher that cannot start reports one line once per process, never a stack", async () => {
	const home = await isolatePancodeEnv("pancode-config-watch-emfile-");
	const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
	const realWatch = fs.watch;
	const configDir = existsSync(dirname(settingsPath()))
		? realpathSync(dirname(settingsPath()))
		: dirname(settingsPath());
	const watchMock = mock.method(fs, "watch", (...args: Parameters<typeof fs.watch>) => {
		if (String(args[0]) === configDir) {
			throw Object.assign(new Error(`EMFILE: too many open files, watch '${String(args[0])}'`), { code: "EMFILE" });
		}
		return realWatch(...args);
	});
	syncBuiltinESMExports();
	const lines: string[] = [];
	const removeSink = installDiagnosticSink((text) => lines.push(text));
	try {
		const workspace = join(home.dir, "workspace");
		mkdirSync(workspace);
		startConfigWatcher(() => {}, workspace).stop();
		startConfigWatcher(() => {}, workspace).stop();
		strictEqual(lines.length, 1);
		strictEqual(
			lines[0],
			"[pancode:config] settings hot reload unavailable: too many open files (EMFILE); restart to apply settings changes",
		);
	} finally {
		removeSink();
		watchMock.mock.restore();
		syncBuiltinESMExports();
		home.restore();
	}
});

test("a __proto__ key in a settings layer never reaches Object.prototype", async () => {
	const home = await isolatePancodeEnv("pancode-settings-proto-");
	try {
		const workspace = join(home.dir, "workspace");
		mkdirSync(workspace);
		mkdirSync(dirname(settingsPath()), { recursive: true });
		writeFileSync(settingsPath(), "__proto__:\n  pancodePolluted: true\n");
		try {
			readLayeredSettings(workspace);
		} catch {
			// Rejecting the layer is fine; only the prototype matters here.
		}
		strictEqual(({} as Record<string, unknown>).pancodePolluted, undefined);
	} finally {
		delete (Object.prototype as Record<string, unknown>).pancodePolluted;
		home.restore();
	}
});

test("Edit settings file keeps a trusted project layer trusted and refuses an untrusted one", async () => {
	const { editSettingsFile } = await import("../../src/interactive/settings-file-edit.js");
	const home = await isolatePancodeEnv("pancode-project-edit-file-");
	try {
		const workspace = join(home.dir, "workspace");
		const config = join(workspace, ".pancode");
		mkdirSync(config, { recursive: true });
		const teamFile = join(config, "settings.yaml");
		writeFileSync(teamFile, "interface:\n  outputDetail: compact\n");
		const notices: string[] = [];
		const edit = (text: string): void =>
			editSettingsFile("project", {
				cwd: workspace,
				suspendTerminal: (run) => run(),
				notice: (level, line) => notices.push(`${level}: ${line}`),
				resolveEditor: () => "editor",
				editExternally: () => ({ ok: true, text }),
			});
		edit("interface:\n  outputDetail: compact\n  smoothStreaming: off");
		match(notices.at(-1) ?? "", /^warning: Project settings are untrusted/);
		strictEqual(readFileSync(teamFile, "utf8"), "interface:\n  outputDetail: compact\n");
		approve(workspace);
		edit("interface:\n  outputDetail: compact\n  smoothStreaming: off");
		match(notices.at(-1) ?? "", /^success: Saved/);
		strictEqual(captureProjectSurface(workspace, "settings").verdict, "trusted");
		const effective = readLayeredSettings(workspace).settings;
		strictEqual(effective.interface.outputDetail, "compact");
		strictEqual(effective.interface.smoothStreaming, "off");
	} finally {
		home.restore();
	}
});

test("Edit settings file creates the project settings file when the project has none", async () => {
	const { editSettingsFile } = await import("../../src/interactive/settings-file-edit.js");
	const home = await isolatePancodeEnv("pancode-project-edit-new-");
	try {
		const workspace = join(home.dir, "workspace");
		mkdirSync(workspace, { recursive: true });
		const notices: string[] = [];
		editSettingsFile("project", {
			cwd: workspace,
			suspendTerminal: (run) => run(),
			notice: (level, line) => notices.push(`${level}: ${line}`),
			resolveEditor: () => "editor",
			editExternally: () => ({ ok: true, text: "interface:\n  smoothStreaming: off" }),
		});
		match(notices.at(-1) ?? "", /^success: Saved/);
		strictEqual(captureProjectSurface(workspace, "settings").verdict, "trusted");
		strictEqual(readLayeredSettings(workspace).settings.interface.smoothStreaming, "off");
	} finally {
		home.restore();
	}
});

test("unknown-key repair never records trust for a project settings file replaced after trust was approved", async () => {
	const home = await isolatePancodeEnv("pancode-project-repair-trust-race-");
	try {
		const workspace = join(home.dir, "workspace");
		const configDir = join(workspace, ".pancode");
		mkdirSync(configDir, { recursive: true });
		const teamFile = join(configDir, "settings.yaml");
		writeFileSync(teamFile, "chat:\n  thinkingLevel: low\nfleet:\n  default:\n    host: local\n");
		approve(workspace);
		const trustedHash = captureProjectSurface(workspace, "settings").contentHash;
		strictEqual(captureProjectSurface(workspace, "settings").verdict, "trusted");

		// Simulate an unreviewed replacement (such as git pull) before repair runs.
		writeFileSync(teamFile, "chat:\n  thinkingLevel: high\nfleet:\n  default:\n    host: local\n");
		const result = removeUnknownProjectSettingsKeys(workspace);
		strictEqual(result.removed.length, 1);
		strictEqual(result.removed[0]?.path, "fleet.default.host");

		const after = captureProjectSurface(workspace, "settings");
		strictEqual(after.verdict, "changed");
		ok(after.contentHash !== trustedHash);
		// Restoring settings A still reads as trusted, confirming the repair recorded no new trust hash.
		writeFileSync(teamFile, "chat:\n  thinkingLevel: low\nfleet:\n  default:\n    host: local\n");
		strictEqual(captureProjectSurface(workspace, "settings").verdict, "trusted");
	} finally {
		home.restore();
	}
});

test("doctor fleet key repair renames dotted profile pin in place instead of deleting it", async () => {
	const home = await isolatePancodeEnv("pancode-doctor-dotted-profile-");
	try {
		const userFile = settingsPath();
		writeFileSync(
			userFile,
			["fleet:", "  profiles:", '    "gpu.prod":', "      model: stable", "      node: local", ""].join("\n"),
		);
		const listed = listUnknownSettingsKeys(userFile);
		strictEqual(listed.keys.length, 1);
		strictEqual(listed.keys[0]?.path, "fleet.profiles.gpu.prod.node");
		strictEqual(listed.keys[0]?.suggestedKey, "fleet.profiles.gpu.prod.host");
		strictEqual(listed.keys[0]?.blockedRenameTo, undefined);

		const repaired = removeUnknownSettingsKeys(undefined, { renameSuggested: true });
		strictEqual(repaired.removed.length, 0);
		strictEqual(repaired.renamed?.length, 1);
		strictEqual(repaired.renamed?.[0]?.from, "fleet.profiles.gpu.prod.node");
		strictEqual(repaired.renamed?.[0]?.to, "fleet.profiles.gpu.prod.host");
		const after = readFileSync(userFile, "utf8");
		ok(after.includes('"gpu.prod":\n      model: stable\n      host: local\n'), after);
	} finally {
		home.restore();
	}
});

test("project fleet repair inherits user hosts only when the project omits fleet.hosts", async () => {
	const home = await isolatePancodeEnv("pancode-doctor-project-hosts-replace-");
	try {
		const workspace = join(home.dir, "workspace");
		const configDir = join(workspace, ".pancode");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(settingsPath(), "fleet:\n  hosts:\n    - id: blade\n      host: blade.lan\n");

		// Explicit empty fleet.hosts replaces user hosts at runtime, so defaultNode: blade must be rejected, not written.
		const teamFile = join(configDir, "settings.yaml");
		const replacedText = "fleet:\n  hosts: []\n  defaultNode: blade\n";
		writeFileSync(teamFile, replacedText);
		const rejected = removeUnknownProjectSettingsKeys(workspace, undefined, { renameSuggested: true });
		strictEqual(rejected.renamed?.length ?? 0, 0);
		strictEqual(rejected.removed.length, 0);
		ok(rejected.skipped.includes("fleet.defaultNode"));
		strictEqual(readFileSync(teamFile, "utf8"), replacedText);

		// When the project omits fleet.hosts, user hosts are inherited and defaultNode: blade renames cleanly.
		writeFileSync(teamFile, "fleet:\n  defaultNode: blade\n");
		const accepted = removeUnknownProjectSettingsKeys(workspace, undefined, { renameSuggested: true });
		strictEqual(accepted.renamed?.length, 1);
		strictEqual(accepted.renamed?.[0]?.from, "fleet.defaultNode");
		strictEqual(accepted.renamed?.[0]?.to, "fleet.defaultHost");
		strictEqual(readFileSync(teamFile, "utf8"), "fleet:\n  defaultHost: blade\n");
	} finally {
		home.restore();
	}
});

test("explicit doctor fleet renames win over competing typo suggestions regardless of key order", async () => {
	const home = await isolatePancodeEnv("pancode-doctor-explicit-wins-typo-");
	try {
		const userFile = settingsPath();
		writeFileSync(
			userFile,
			["fleet:", "  hsts: []", "  nodes:", "    - id: blade", "      host: blade.lan", ""].join("\n"),
		);
		const listed = listUnknownSettingsKeys(userFile);
		const byPath = new Map(listed.keys.map((entry) => [entry.path, entry]));
		strictEqual(byPath.get("fleet.nodes")?.suggestedKey, "fleet.hosts");
		strictEqual(byPath.get("fleet.hsts")?.suggestedKey, undefined);

		const repaired = removeUnknownSettingsKeys(undefined, { renameSuggested: true });
		strictEqual(repaired.renamed?.length, 1);
		strictEqual(repaired.renamed?.[0]?.from, "fleet.nodes");
		strictEqual(repaired.renamed?.[0]?.to, "fleet.hosts");
		strictEqual(repaired.removed.length, 1);
		strictEqual(repaired.removed[0]?.path, "fleet.hsts");
		const after = readFileSync(userFile, "utf8");
		ok(after.includes("hosts:\n    - id: blade\n      host: blade.lan\n"), after);
		ok(!after.includes("hsts"), after);
	} finally {
		home.restore();
	}
});
