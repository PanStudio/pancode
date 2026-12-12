// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { compatibilityVersion, isDevVersion } from "../core/build-info.js";
import { readPancodeVersion } from "../core/package-root.js";
import {
	getProductAnalyticsStatus,
	productMeasurement,
	setProductAnalyticsConsent,
} from "../domains/install/product-analytics.js";
import { printError } from "./argv.js";
import { helpRequested } from "./lib/help.js";
import { leaves } from "./specs/analytics.js";

const NO_COLLECTOR = "No collector configured. Nothing is sent.";
const HELP = `pancode analytics status|preview|on|off

Inspect or opt in to product analytics (off by default).
${NO_COLLECTOR}

${leaves.map(({ path, summary }) => `  ${path[1]?.padEnd(9)}${summary}`).join("\n")}

PANCODE_PRODUCT_ANALYTICS=1 opts in for one invocation unless you saved off.
PANCODE_PRODUCT_ANALYTICS=0 disables analytics for this invocation.
DO_NOT_TRACK overrides opt-in unless empty, 0 or false.
This does not change local agent journals or /report.
`;

export function runAnalyticsCommand(args: ReadonlyArray<string>): number {
	if (helpRequested(args)) {
		process.stdout.write(HELP);
		return 0;
	}
	const [verb = "status"] = args;
	if (args.length > 1 || !leaves.some(({ path }) => path[1] === verb)) {
		printError("usage: pancode analytics status|preview|on|off");
		return 2;
	}
	if (verb === "preview") {
		const version = readPancodeVersion();
		const dev = isDevVersion(version);
		const options = { now: new Date(), version: dev ? compatibilityVersion(version) : version };
		const receipts = (["install", "upgrade", "active"] as const).map((event) => productMeasurement(event, options));
		if (receipts.includes(null)) {
			printError("This version or platform is not eligible for a product analytics receipt.");
			return 1;
		}
		process.stdout.write(
			`${NO_COLLECTOR}\n${dev ? "Development build: example for the release version.\n" : ""}` +
				`Receipt previews (each has a one-time number):\n${JSON.stringify(receipts, null, 2)}\n`,
		);
		return 0;
	}
	try {
		const status =
			verb === "on" || verb === "off" ? setProductAnalyticsConsent(verb === "on") : getProductAnalyticsStatus();
		const saved = status.savedConsent === "unset" ? "off (default)" : status.savedConsent;
		const reason = status.suppressedBy ?? (status.envOverride ? "PANCODE_PRODUCT_ANALYTICS=1" : null);
		process.stdout.write(`Product analytics: ${saved}. This invocation: ${status.enabled ? "on" : "off"}`);
		process.stdout.write(reason ? ` (${reason}).\n` : ".\n");
		process.stdout.write(`${NO_COLLECTOR}\n`);
		if (verb === "on")
			process.stdout.write(
				"PanCode will ask again before sending any product analytics unless you set PANCODE_PRODUCT_ANALYTICS=1.\n",
			);
		return 0;
	} catch (error) {
		printError(`Product analytics: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}
