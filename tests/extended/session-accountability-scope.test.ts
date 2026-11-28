// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual } from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { openRunRegistry } from "../../src/domains/dispatch/state.js";
import { CURRENT_SESSION_FORMAT_VERSION } from "../../src/engine/session.js";
import { AccountabilityArtifactProvider } from "../../src/session-control/view-artifacts/accountability.js";
import { fixtureReceiptDraft } from "../harness/receipt.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";
import { writeSettledRun } from "../harness/settled-run.js";

// Run scopes are machine-wide. `/view` folds their sealed assessments for a
// session, so it must fold only the runs that session can see: its own, plus
// runs recorded in the same project, never another project's (#434).
test("/view accountability folds the runs the session sees and excludes other projects", async () => {
	const home = await isolatePancodeEnv("pancode-session-accountability-");
	try {
		const project = join(home.dir, "project");
		const otherProject = join(home.dir, "other-project");
		mkdirSync(project);
		mkdirSync(otherProject);
		const ledger = openRunRegistry();
		const runs = [
			{ sessionId: "session-a", cwd: project, success: true },
			{ sessionId: "session-b", cwd: project, success: false },
			{ sessionId: "session-c", cwd: otherProject, success: true },
			{ sessionId: null, cwd: project, success: false },
		] as const;
		for (const [index, item] of runs.entries()) {
			const run = ledger.create({
				agentId: `worker-${index}`,
				executionRole: "builder",
				task: "accountability fixture",
				connectionId: "local",
				wireModelId: "model",
				runtimeId: "openai",
				runtimeKind: "http",
				sessionId: item.sessionId,
				cwd: item.cwd,
			});
			const endedAt = new Date().toISOString();
			ledger.update(run.id, { endedAt, status: "completed" });
			const settled = { ...run, endedAt };
			await writeSettledRun(pancodeStateDir(), {
				...fixtureReceiptDraft(settled),
				sessionId: item.sessionId,
				lineage: { parentRunId: null, rootRunId: run.id, attempt: item.success ? 0 : 1, depth: 0 },
				verification: { state: "verified", basis: "validation-tool" },
			});
		}
		await ledger.persist();
		const provider = new AccountabilityArtifactProvider({
			stateDir: pancodeStateDir(),
			sessionMeta: {
				id: "session-a",
				cwd: project,
				cwdHash: "fixture",
				createdAt: "2026-09-25T00:00:00Z",
				endedAt: null,
				model: null,
				connection: null,
				pancodeVersion: "0.5.6",
				piMonoVersion: "fixture",
				platform: "linux",
				nodeVersion: process.version,
				sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION,
			},
		});
		const [artifact] = await provider.list();
		const loaded = await artifact?.load();
		deepStrictEqual(loaded?.lines.slice(0, 5), [
			"# Accountability",
			"",
			"first-pass success: 1/3 (33%)",
			"unverified successes: 0",
			"ungrounded claims: 0",
		]);
	} finally {
		home.restore();
	}
});
