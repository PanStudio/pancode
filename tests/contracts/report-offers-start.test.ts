// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { ok, strictEqual } from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { telemetryHub } from "../../src/core/telemetry/hub.js";
import type { ApplicationScope } from "../../src/interactive/application/scope.js";
import { startReportOffers } from "../../src/interactive/application/startup.js";

test("the report-offer watcher listens before the loop turns, ahead of the first hydrated frame", async () => {
	// Stage 1 has the watcher module loaded by the time the application starts.
	await import("../../src/domains/report/extension.js");
	const scope = {
		deps: {
			stateDir: mkdtempSync(join(tmpdir(), "report-offers-start-")),
			chat: { isStreaming: () => false, turnPreparation: () => ({ phase: "idle" }) },
		},
		lastOperatorInputAt: Date.now(),
	} as unknown as ApplicationScope;
	const before = telemetryHub().listeners("domain.failed").length;
	let turned = false;
	setImmediate(() => {
		turned = true;
	});
	startReportOffers(scope);
	try {
		for (let tick = 0; tick < 50 && !scope.reportOffers; tick++) await Promise.resolve();
		strictEqual(turned, false, "the loop turned before the check");
		ok(scope.reportOffers, "the watcher started on a later loop turn");
		strictEqual(telemetryHub().listeners("domain.failed").length, before + 1);
	} finally {
		scope.reportOffers?.dispose();
	}
});
