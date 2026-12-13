// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { setTimeout } from "node:timers/promises";
import { backgroundCapability } from "../../contracts/launch-capability.js";
import { findLocalServer } from "../local-server.js";
import { readTailscaleStatus } from "../pancode/http-shims.js";
import {
	backgroundStatus,
	installBackgroundFromOptions,
	startCurrentBackground,
	tailnetTicketUrl,
} from "./background.js";
import { type BackgroundConfig, backgroundPaths, readBackgroundConfig } from "./background-config.js";
import type { LaunchPaths } from "./desktop-entry.js";

export interface PhoneAccessChoice {
	label: string;
	value: string;
}

export interface PhoneAccessUi {
	choose(heading: string[], choices: ReadonlyArray<PhoneAccessChoice>): Promise<string | null>;
	say(line: string): void;
	link(url: string): void;
}

export type PhoneAccessMode = "suggest" | "asked";
export type PhoneAccessOutcome = "on" | "declined" | "unavailable";

const TAILNET_WAIT_MS = 20_000;
const TAILNET_POLL_MS = 1_000;

/**
 * Turn on private Tailscale phone access for the background GUI service and present a one-time sign-in link.
 * Never runs sudo, never opens a browser, and never logs the ticket URL.
 */
export async function offerPhoneAccess(
	directory: string,
	launch: LaunchPaths,
	ui: PhoneAccessUi,
	mode: PhoneAccessMode,
	platform: NodeJS.Platform = process.platform,
): Promise<PhoneAccessOutcome> {
	const status = await readTailscaleStatus(process.env, platform);
	if (!status.ok) {
		ui.say(
			"Using PanCode from a phone needs Tailscale on this computer and on the phone. Everything else works without it.",
		);
		return "unavailable";
	}
	if (mode === "suggest" && !status.status.ownPhone) {
		ui.say("To use PanCode from a phone later, run pancode configure, Workspace, Use PanCode from a phone.");
		return "unavailable";
	}
	if (mode === "suggest") {
		const answer = await ui.choose(
			[
				"Your phone is on your Tailscale network. Do you also want to use PanCode from your phone?",
				"A phone that is signed in can do everything you can do here.",
			],
			[
				{ label: "Yes, turn on phone access", value: "yes" },
				{ label: "Not now", value: "no" },
			],
		);
		if (answer !== "yes") return "declined";
	}
	const capability = backgroundCapability(platform);
	if (!capability.available) {
		ui.say("Run pancode gui --tailnet to use it from a phone while that terminal stays open.");
		return "unavailable";
	}
	try {
		const current = await backgroundStatus(directory, undefined, undefined, platform);
		if (current.status === "installed" && "configuredTailnet" in current && current.configuredTailnet) {
			if (!current.ready) {
				await startCurrentBackground(directory, launch, undefined, undefined, platform);
			}
		} else {
			await installBackgroundFromOptions(directory, launch, { tailnet: true }, platform);
		}
	} catch (error) {
		ui.say(error instanceof Error ? error.message : String(error));
		return "unavailable";
	}
	const configPath = backgroundPaths(directory, platform).config;
	let config: BackgroundConfig;
	try {
		config = await readBackgroundConfig(configPath);
	} catch (error) {
		ui.say(error instanceof Error ? error.message : String(error));
		return "unavailable";
	}
	const shownErrors = new Set<string>();
	let lastError: string | null = null;
	let livePort = config.port;
	let published = false;
	let deadline = performance.now() + TAILNET_WAIT_MS;
	for (;;) {
		const meta = await findLocalServer(config.port, config.token);
		if (meta?.tailnetOrigin) {
			livePort = meta.port ?? config.port;
			published = true;
			break;
		}
		if (meta === null) {
			try {
				config = await readBackgroundConfig(configPath);
			} catch {
				// Keep polling with the last verified config until the wait expires.
			}
		}
		const tailnetError = meta?.tailnetError ?? null;
		if (tailnetError) {
			lastError = tailnetError;
			if (!shownErrors.has(tailnetError)) {
				shownErrors.add(tailnetError);
				const next = await ui.choose(
					[tailnetError],
					[
						{ label: "I fixed it, check again", value: "retry" },
						{ label: "Not now", value: "cancel" },
					],
				);
				if (next !== "retry") return "declined";
				deadline = performance.now() + TAILNET_WAIT_MS;
				continue;
			}
		}
		const remaining = deadline - performance.now();
		if (remaining <= 0) break;
		await setTimeout(Math.min(TAILNET_POLL_MS, remaining));
	}
	if (!published) {
		ui.say(
			lastError ??
				"Tailscale did not publish this computer's address in time. Check 'pancode gui background status' and try again.",
		);
		return "unavailable";
	}
	let url: string | null;
	try {
		url = await tailnetTicketUrl(directory, `http://127.0.0.1:${livePort}/`, platform);
	} catch (error) {
		ui.say(error instanceof Error ? error.message : String(error));
		return "unavailable";
	}
	if (!url) {
		ui.say("Could not create a one-time sign-in link. Check 'pancode gui background status' and try again.");
		return "unavailable";
	}
	ui.link(url);
	return "on";
}
