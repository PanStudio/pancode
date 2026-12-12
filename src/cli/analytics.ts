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
import type { Wizard } from "./configure-onboarding-state.js";
import { helpRequested } from "./lib/help.js";
import { leaves } from "./specs/analytics.js";

const NO_COLLECTOR = "No collector configured. Nothing is sent.";
const HELP = `pancode analytics status|preview|on|off

Inspect or opt in to product analytics (off by default).
${NO_COLLECTOR}

${leaves.map(({ path, summary }) => `  ${path[1]?.padEnd(9)}${summary}`).join("\n")}

PANCODE_PRODUCT_ANALYTICS=1 or 0 overrides the saved choice for one invocation.
DO_NOT_TRACK=1 takes precedence. This does not change local agent journals or /report.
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
		const receipt = productMeasurement("active", { version: dev ? compatibilityVersion(version) : version });
		if (!receipt) {
			printError("This version or platform is not eligible for a product analytics receipt.");
			return 1;
		}
		process.stdout.write(
			`${NO_COLLECTOR}\n${dev ? "Development build: example for the release version.\n" : ""}` +
				`Daily activity preview (one-time receipt number):\n${JSON.stringify(receipt, null, 2)}\n`,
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
		return 0;
	} catch (error) {
		printError(`Product analytics: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

export async function offerProductAnalytics(
	wizard: Pick<Wizard, "select" | "rail" | "input" | "output" | "presenter" | "answer" | "host">,
): Promise<void> {
	if (wizard.host?.cancelled()) return;
	try {
		const status = getProductAnalyticsStatus();
		if (status.savedConsent !== "unset" || status.suppressedBy || status.envOverride) return;
		const result = await wizard.select<boolean>({
			heading: [
				"Opt in to sharing product statistics with PanStudio?",
				"Count installs, upgrades and daily activity by PanCode version, OS and CPU type.",
				"Each receipt has a UTC day and a random number. No code, prompts or permanent ID.",
				NO_COLLECTOR,
			],
			choices: [
				{ label: "Keep off", value: false },
				{ label: "Opt in", value: true },
			],
			initialIndex: 0,
			railPrefix: wizard.rail,
			input: wizard.input,
			output: wizard.output,
			clearOnExit: true,
			backLabel: "keep off",
		});
		const enabled = result.kind === "selected" && result.value === true && !wizard.host?.cancelled();
		const saved = setProductAnalyticsConsent(enabled, { onlyIfUnset: true });
		wizard.answer("Product analytics", saved.savedConsent === "on" ? "On" : "Off");
	} catch (error) {
		wizard.presenter.warn(
			`Product analytics choice unavailable: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}
