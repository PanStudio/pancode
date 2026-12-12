// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, fail, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createCollector } from "../../apps/pancode-analytics/collector.js";
import { offerProductAnalytics } from "../../src/cli/analytics.js";
import { createInstallPresenter } from "../../src/cli/install-presenter.js";
import { runUpgradeCommand } from "../../src/cli/upgrade.js";
import type { ProductMeasurement } from "../../src/core/product-analytics.js";
import { pancodeStatePath } from "../../src/core/xdg.js";
import { installerPackageRoot } from "../../src/domains/install/install-method.js";
import {
	getProductAnalyticsStatus,
	recordProductEvent,
	setProductAnalyticsConsent,
} from "../../src/domains/install/product-analytics.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

test("product consent is explicit, independent of the installer override and rechecked before each receipt", async (t) => {
	const home = await isolatePancodeEnvForTest(t, "analytics-consent-");
	for (const key of [
		"AI_AGENT",
		"CI",
		"DO_NOT_TRACK",
		"PANCODE_BUNDLE",
		"PANCODE_PRODUCT_ANALYTICS",
		"PANCODE_UPGRADE_PARENT",
	])
		delete process.env[key];
	const path = join(pancodeStatePath(), "analytics.json");
	const receipts: ProductMeasurement[] = [];
	let now = new Date();
	const collector = createCollector({ now: () => now });
	t.after(() => collector.close());
	const options = {
		version: "0.9.10",
		platform: "linux",
		arch: "x64",
		transport: (receipt: ProductMeasurement) => {
			now = new Date(receipt.day);
			const response = collector.handleRequest({
				method: "POST",
				url: "/v1/measure",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(receipt),
			});
			strictEqual(response.status, 202);
			receipts.push(receipt);
		},
	} as const;
	strictEqual(await recordProductEvent("active", options), "disabled");
	strictEqual(existsSync(path), false);
	let prompts = 0;
	const wizard: Parameters<typeof offerProductAnalytics>[0] = {
		input: process.stdin,
		output: process.stdout,
		rail: "",
		presenter: createInstallPresenter(),
		answer: () => {},
		select: async ({ choices, initialIndex }) => {
			prompts++;
			const choice = choices[initialIndex ?? 0] ?? fail("no initial choice");
			return { kind: "selected", value: choice.value };
		},
	};
	await offerProductAnalytics(wizard);
	await offerProductAnalytics(wizard);
	strictEqual(prompts, 1);
	strictEqual(getProductAnalyticsStatus().savedConsent, "off");
	const current = join(home.dir, "versions", "0.9.10");
	const root = installerPackageRoot(current);
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "package.json"), JSON.stringify({ version: options.version }));
	process.env.PANCODE_INSTALL_GUI = "0";
	process.env.PANCODE_INSTALL_TRANSITION = "fresh";
	process.env.PANCODE_PRODUCT_ANALYTICS = "1";
	const exit = await runUpgradeCommand(["--post-install", "--json"], {
		inspectInstallation: () => ({
			kind: "installer",
			root,
			entry: join(root, "dist/cli/index.js"),
			prefix: current,
			installer: {
				root: home.dir,
				current,
				previous: null,
				channel: "latest",
				node: process.execPath,
				nodeVersion: process.versions.node,
				nodeBuild: "linux-x64",
				launcher: join(home.dir, "pancode"),
			},
		}),
		runDoctorFixAfterInstall: async () => {},
		restoreRuntimeComponents: async () => ({ restored: [], missing: [] }),
		productTransport: options.transport,
	});
	strictEqual(exit, 0);
	delete process.env.PANCODE_PRODUCT_ANALYTICS;
	strictEqual(getProductAnalyticsStatus().enabled, false);
	setProductAnalyticsConsent(true);
	const before = readFileSync(path, "utf8");
	await recordProductEvent("active");
	strictEqual(readFileSync(path, "utf8"), before);
	process.env.PANCODE_PRODUCT_ANALYTICS = "0";
	await recordProductEvent("active", options);
	process.env.PANCODE_PRODUCT_ANALYTICS = "1";
	process.env.DO_NOT_TRACK = "1";
	await recordProductEvent("active", options);
	delete process.env.PANCODE_PRODUCT_ANALYTICS;
	delete process.env.DO_NOT_TRACK;
	deepStrictEqual(
		receipts.map((r) => r.event),
		["install"],
	);
	await recordProductEvent("active", options);
	await recordProductEvent("active", options);
	setProductAnalyticsConsent(false);
	await recordProductEvent("upgrade", options);
	deepStrictEqual(
		receipts.map((r) => r.event),
		["install", "active"],
	);
});
