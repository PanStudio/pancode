#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Worker subprocess entry point.
 *
 * Installs the control-lane stderr guard and process title before dynamically
 * importing `./main.js`, so no static import in the worker module graph (in
 * source or in the split bundle) can write unguarded to stderr before the guard
 * is in place.
 */

import { mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { guardWorkingFolder } from "../core/unread-links.js";
import { resolvePancodeDirs } from "../core/xdg.js";
import { guardControlLane } from "./control-lane-guard.js";

// First statement, so no stderr write in this process (a fatal message carrying
// spec or model text included) reaches the orchestrator as a control frame.
guardControlLane();

// Tokenless detached spool-expiry sweeper invoked via the worker entry point (#41).
if (process.argv.includes("--sweep-spools")) {
	process.title = "pancode-worker-sweeper";
	const { runDetachedSpoolSweeper } = await import("./detach-expiry.js");
	process.exitCode = await runDetachedSpoolSweeper().catch(() => 0);
} else {
	// Record a live PID lease when running from a host-managed worker install so
	// concurrent `fleet hosts setup` pruning on another client never removes our
	// directory even after `process.title` overwrites /proc/pid/cmdline (#30).
	try {
		const rawRoot = path.join(resolvePancodeDirs().data, "workers");
		let workersRoot: string;
		try {
			workersRoot = realpathSync(rawRoot);
		} catch {
			workersRoot = path.resolve(rawRoot);
		}
		const rel = path.relative(workersRoot, fileURLToPath(import.meta.url));
		const managedMatch = /^([0-9a-f]{64})[/\\]/u.exec(rel);
		if (managedMatch?.[1] !== undefined) {
			const runningDir = path.join(workersRoot, ".running");
			try {
				mkdirSync(runningDir, { mode: 0o700 });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const leasePath = path.join(runningDir, String(process.pid));
			const tmpPath = `${leasePath}.tmp`;
			writeFileSync(tmpPath, `${managedMatch[1]}\n`, { mode: 0o600 });
			renameSync(tmpPath, leasePath);
			process.once("exit", () => {
				try {
					rmSync(leasePath, { force: true });
				} catch {
					// Prune reaps stale PID leases whose process is gone.
				}
			});
		}
	} catch {
		// Best-effort lease; pruning also inspects live processes.
	}

	// A fleet run puts N of these in the process table at once. Name the process
	// before the spec arrives so an early failure is still identifiable; the agent
	// id is appended once the spec is parsed.
	process.title = "pancode-worker";

	// Best-effort startup expiry sweep alongside worker init (never blocks admission or throws).
	void import("./detach-expiry.js").then((mod) => mod.sweepExpiredRemoteSpools()).catch(() => undefined);

	guardWorkingFolder();
	await import("./main.js").catch((err: unknown) => {
		const msg = err instanceof Error ? err.message : String(err);
		process.stderr.write(`[worker] fatal: ${msg}\n`);
		process.exitCode = 2;
	});
}
