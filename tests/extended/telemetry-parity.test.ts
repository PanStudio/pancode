// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** The parity fixture on disk, read live the way the TUI and ACP read it: every DTO passes the §13.1 lie detectors. */
import { deepStrictEqual, ok } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { TelemetryView } from "../../src/domains/telemetry/contract.js";
import type { LiveTelemetryModel } from "../../src/domains/telemetry/telemetry-live.js";
import { createLiveTelemetryModel } from "../../src/domains/telemetry/telemetry-live.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";
import { dtoLies } from "../harness/telemetry-lies.js";
import { PARITY_SESSION, seedParitySession } from "../harness/telemetry-view.js";

let isolated: IsolatedPancodeEnv | undefined;
let stateDir = "";
let model: LiveTelemetryModel;
let view: TelemetryView;

before(async () => {
	isolated = await isolatePancodeEnv("pancode-telemetry-parity-home-");
	stateDir = mkdtempSync(join(tmpdir(), "pancode-telemetry-parity-"));
	await seedParitySession(stateDir);
	model = createLiveTelemetryModel({ stateDir: () => stateDir });
	model.bind(PARITY_SESSION);
	const seeded = new Promise<void>((resolve) =>
		model.subscribe("session", () => {
			if (model.live()?.seeding === false) resolve();
		}),
	);
	model.live();
	await seeded;
	const live = model.live();
	ok(live);
	view = live;
});

after(() => {
	model?.stop();
	if (stateDir) rmSync(stateDir, { recursive: true, force: true });
	isolated?.restore();
	isolated = undefined;
});

test("no DTO the surfaces read tells a lie the detectors know (§13.1)", () => {
	for (const [name, dto] of Object.entries({
		session: view.session(),
		calls: view.calls(),
		costByModel: view.cost("model"),
		costByRole: view.cost("role"),
		costByTurn: view.cost("turn"),
		cache: view.cache(),
		timeline: view.timeline(),
		whyStopped: view.whyStopped(),
		runs: view.runs(),
	}))
		deepStrictEqual(dtoLies(dto), [], name);
});
