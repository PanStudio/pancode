// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, strictEqual } from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { pancodeStateDir } from "../../src/core/xdg.js";
import { bashTool } from "../../src/tools/bash.js";
import { toolPresentationPolicy } from "../../src/tools/presentation.js";
import { shapeToolResult, sweepExpiredToolOffloads, TOOL_OFFLOAD_MAX_AGE_MS } from "../../src/tools/result-shaping.js";
import type { ToolSpec } from "../../src/tools/tool-spec.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

describe("contracts/result-shaping", () => {
	let scratch: IsolatedPancodeEnv;

	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-sweep-contract-");
	});

	afterEach(() => scratch.restore());

	it("returns zero removed and skipped when scratch directory is absent", async () => {
		const result = await sweepExpiredToolOffloads();
		deepStrictEqual(result, { removed: 0, skipped: 0 });
	});

	it("sweeps expired offload files and cleans up empty session directories", async () => {
		const scratchDir = join(pancodeStateDir(), "scratch");
		const sessionDir = join(scratchDir, "session-1");
		mkdirSync(sessionDir, { recursive: true });

		const expiredPath = join(sessionDir, "expired.txt");
		const freshPath = join(sessionDir, "fresh.txt");
		writeFileSync(expiredPath, "expired content");
		writeFileSync(freshPath, "fresh content");

		const now = Date.now();
		const oldTime = (now - TOOL_OFFLOAD_MAX_AGE_MS - 10_000) / 1000;
		utimesSync(expiredPath, oldTime, oldTime);

		// A sweep stopped at shutdown removes nothing; the next launch sweeps again.
		deepStrictEqual(await sweepExpiredToolOffloads(now, () => true), { removed: 0, skipped: 0 });
		strictEqual(existsSync(expiredPath), true);
		const result = await sweepExpiredToolOffloads(now);
		deepStrictEqual(result, { removed: 1, skipped: 0 });
		strictEqual(existsSync(freshPath), true);
	});

	it("tolerates missing files and counts permission errors into skipped figure", async () => {
		const scratchDir = join(pancodeStateDir(), "scratch");
		const unreadableDir = join(scratchDir, "unreadable-session");
		mkdirSync(unreadableDir, { recursive: true });
		chmodSync(unreadableDir, 0);

		try {
			const result = await sweepExpiredToolOffloads();
			strictEqual(result.removed, 0);
			strictEqual(result.skipped, 1);
		} finally {
			chmodSync(unreadableDir, 0o755);
		}
	});

	it("reports offload write errors in truncation notice and details when scratch write fails (C60)", () => {
		// Block the session offload directory with a regular file so mkdir/write fails deterministically.
		const scratchDir = join(pancodeStateDir(), "scratch");
		mkdirSync(scratchDir, { recursive: true });
		writeFileSync(join(scratchDir, "blocked-session"), "not a directory");

		const oversize = `${"line-content-0123456789\n".repeat(120)}`;
		const baseSpec: ToolSpec = {
			...bashTool,
			metadata: {
				objective: "test",
				uiLabel: "test",
				resultSizePolicy: { kind: "truncate", maxBytes: 512, followUpHint: "Narrow the output." },
			},
		};
		const tailSpec: ToolSpec = {
			...baseSpec,
			metadata: {
				objective: "test",
				uiLabel: "test",
				resultSizePolicy: { kind: "truncate", maxBytes: 512, followUpHint: "Narrow the output." },
				resultDisposition: {
					presentation: { ...toolPresentationPolicy("bash", undefined), maxBytes: 512, overflow: "tail" },
					context: { mode: "bounded", maxBytes: 512, excerpt: "tail" },
				},
			},
		};

		const headResult = shapeToolResult(baseSpec, { kind: "ok", output: oversize }, { sessionId: "blocked-session" });
		strictEqual(headResult.kind, "ok");
		match(headResult.output, /Could not save full output:/);
		const headSize = (headResult.details as { resultSize?: { offloadPath?: string; offloadError?: string } })?.resultSize;
		strictEqual(headSize?.offloadPath, undefined);
		strictEqual(typeof headSize?.offloadError, "string");
		strictEqual((headSize?.offloadError?.length ?? 0) > 0, true);

		const tailResult = shapeToolResult(tailSpec, { kind: "ok", output: oversize }, { sessionId: "blocked-session" });
		strictEqual(tailResult.kind, "ok");
		match(tailResult.output, /Could not save full output:/);
		match(tailResult.modelContext ?? "", /Could not save full output:/);
		const tailSize = (tailResult.details as { resultSize?: { offloadPath?: string; offloadError?: string } })?.resultSize;
		strictEqual(tailSize?.offloadPath, undefined);
		strictEqual(typeof tailSize?.offloadError, "string");
		strictEqual((tailSize?.offloadError?.length ?? 0) > 0, true);

		// When presentation fits but context truncates, the second offload attempt's failure must still reach modelContext and retrieval metadata.
		const contextOnlySpec: ToolSpec = {
			...baseSpec,
			metadata: {
				objective: "test",
				uiLabel: "test",
				resultSizePolicy: { kind: "truncate", maxBytes: 16_384, followUpHint: "Narrow the output." },
				resultDisposition: {
					presentation: { ...toolPresentationPolicy("bash", undefined), maxBytes: 16_384, overflow: "tail" },
					context: { mode: "bounded", maxBytes: 512, excerpt: "tail" },
				},
			},
		};
		const contextOnlyResult = shapeToolResult(
			contextOnlySpec,
			{ kind: "ok", output: oversize },
			{ sessionId: "blocked-session" },
		);
		strictEqual(contextOnlyResult.kind, "ok");
		match(contextOnlyResult.modelContext ?? "", /Could not save full output:/);
		const disposition = (contextOnlyResult.details as { resultDisposition?: { retrieval?: string } })?.resultDisposition;
		match(disposition?.retrieval ?? "", /Could not save full output:/);
	});
});
