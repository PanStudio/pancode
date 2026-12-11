// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual } from "node:assert/strict";
import { after, before, test } from "node:test";
import { runPancodeCommand } from "../../src/cli/pancode.js";
import { copilotKeychainAllowed } from "../../src/core/copilot-keychain.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

let env: IsolatedPancodeEnv;
before(async () => {
	env = await isolatePancodeEnv("pancode-copilot-keychain-");
});
after(() => env.restore());

// Module state is process-wide and only ever opens, so the closed surface is checked first.
test("headless `run` keeps the keychain closed even under the interactive marker; ACP opens it", async () => {
	const marker = process.env.PANCODE_INTERACTIVE;
	process.env.PANCODE_INTERACTIVE = "1";
	try {
		const seen: boolean[] = [];
		const boot = async () => {
			seen.push(copilotKeychainAllowed());
			return { exitCode: 0, bootTimeMs: 0 };
		};
		await runPancodeCommand({ headless: { prompt: "fixture" } }, { bootOrchestrator: boot });
		await runPancodeCommand({ acp: {} }, { bootOrchestrator: boot });
		deepStrictEqual(seen, [false, true]);
	} finally {
		if (marker === undefined) delete process.env.PANCODE_INTERACTIVE;
		else process.env.PANCODE_INTERACTIVE = marker;
	}
});
