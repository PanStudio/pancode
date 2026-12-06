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

import { guardControlLane } from "./control-lane-guard.js";

// First statement, so no stderr write in this process (a fatal message carrying
// spec or model text included) reaches the orchestrator as a control frame.
guardControlLane();

// A fleet run puts N of these in the process table at once. Name the process
// before the spec arrives so an early failure is still identifiable; the agent
// id is appended once the spec is parsed.
process.title = "pancode-worker";

await import("./main.js").catch((err: unknown) => {
	const msg = err instanceof Error ? err.message : String(err);
	process.stderr.write(`[worker] fatal: ${msg}\n`);
	process.exitCode = 2;
});
