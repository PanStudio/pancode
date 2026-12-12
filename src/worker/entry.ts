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

import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { guardControlLane } from "./control-lane-guard.js";

// First statement, so no stderr write in this process (a fatal message carrying
// spec or model text included) reaches the orchestrator as a control frame.
guardControlLane();

// Record a live PID lease when running from a host-managed worker install so
// concurrent `fleet hosts setup` pruning on another client never removes our
// directory even after `process.title` overwrites /proc/pid/cmdline (#30).
const MANAGED_WORKER_DIR_RE = /^(.*[/\\]\.local[/\\]share[/\\]pancode[/\\]workers)[/\\]([0-9a-f]{64})[/\\]/u;
const managedMatch = MANAGED_WORKER_DIR_RE.exec(fileURLToPath(import.meta.url));
if (managedMatch?.[1] !== undefined && managedMatch[2] !== undefined) {
	try {
		const runningDir = path.join(managedMatch[1], ".running");
		try {
			mkdirSync(runningDir, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const leasePath = path.join(runningDir, String(process.pid));
		const tmpPath = `${leasePath}.tmp`;
		writeFileSync(tmpPath, `${managedMatch[2]}\n`, { mode: 0o600 });
		renameSync(tmpPath, leasePath);
		process.once("exit", () => {
			try {
				rmSync(leasePath, { force: true });
			} catch {
				// Prune reaps stale PID leases whose process is gone.
			}
		});
	} catch {
		// Best-effort lease; pruning also inspects live processes.
	}
}

// A fleet run puts N of these in the process table at once. Name the process
// before the spec arrives so an early failure is still identifiable; the agent
// id is appended once the spec is parsed.
process.title = "pancode-worker";

await import("./main.js").catch((err: unknown) => {
	const msg = err instanceof Error ? err.message : String(err);
	process.stderr.write(`[worker] fatal: ${msg}\n`);
	process.exitCode = 2;
});
