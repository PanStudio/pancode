// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { startedUnderPancodeAgent } from "../../core/agent-environment.js";
import { readPancodeVersion } from "../../core/package-root.js";
import type { ProductMeasurement } from "../../core/product-analytics.js";
import { isMeasurementDay, isProductMeasurement } from "../../core/product-analytics.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { readRegularFileSync } from "../../core/state-boundary.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeStateDir, pancodeStatePath, stateRootRemoved } from "../../core/xdg.js";

interface AnalyticsState {
	v: 1;
	consent?: "on" | "off";
	lastActiveDay?: string;
	installed?: true;
	lastUpgradeVersion?: string;
}

function readState(path: string): AnalyticsState {
	let state: unknown;
	try {
		state = JSON.parse(readRegularFileSync(path).toString("utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { v: 1 };
		throw error;
	}
	if (
		!isRecord(state) ||
		state.v !== 1 ||
		(state.consent !== undefined && state.consent !== "on" && state.consent !== "off") ||
		(state.lastActiveDay !== undefined && !isMeasurementDay(state.lastActiveDay)) ||
		(state.installed !== undefined && state.installed !== true) ||
		(state.lastUpgradeVersion !== undefined && typeof state.lastUpgradeVersion !== "string")
	)
		throw new Error(`Cannot read the product analytics choice in ${path}`);
	return {
		v: 1,
		...(state.consent !== undefined ? { consent: state.consent } : {}),
		...(state.lastActiveDay !== undefined ? { lastActiveDay: state.lastActiveDay } : {}),
		...(state.installed === true ? { installed: true } : {}),
		...(state.lastUpgradeVersion !== undefined ? { lastUpgradeVersion: state.lastUpgradeVersion } : {}),
	};
}

function writeState(path: string, state: AnalyticsState): void {
	safeResourceWrite(path, `${JSON.stringify(state)}\n`, { mode: 0o600 });
}

function agentShell(): boolean {
	return startedUnderPancodeAgent() || Boolean(process.env.PANCODE_AUTONOMY_CEILING);
}

function suppression() {
	if (agentShell()) return "agent shell";
	if (process.env.DO_NOT_TRACK === "1") return "DO_NOT_TRACK=1";
	if (process.env.CI && process.env.CI !== "false" && process.env.CI !== "0") return "CI";
	if (process.env.PANCODE_BUNDLE?.trim()) return "offline bundle";
	const override = process.env.PANCODE_PRODUCT_ANALYTICS;
	if (override === "0") return "PANCODE_PRODUCT_ANALYTICS=0";
	if (override !== undefined && override !== "1") return "invalid PANCODE_PRODUCT_ANALYTICS";
	return null;
}

function status(state: AnalyticsState) {
	const suppressedBy = suppression();
	const envOverride = process.env.PANCODE_PRODUCT_ANALYTICS === "1";
	return {
		savedConsent: state.consent ?? "unset",
		enabled: !suppressedBy && (envOverride || state.consent === "on"),
		envOverride,
		suppressedBy,
	};
}

export function getProductAnalyticsStatus() {
	return status(readState(join(pancodeStatePath(), "analytics.json")));
}

export function setProductAnalyticsConsent(enabled: boolean, options: { onlyIfUnset?: boolean } = {}) {
	if (agentShell()) throw new Error("Change product analytics from your own terminal, not a PanCode agent shell.");
	const path = join(pancodeStateDir(), "analytics.json");
	return withStateFileLockSync(path, () => {
		const state = readState(path);
		if (!options.onlyIfUnset || state.consent === undefined) {
			state.consent = enabled ? "on" : "off";
			writeState(path, state);
		}
		return status(state);
	});
}

interface MeasurementOptions {
	now?: Date;
	version?: string;
	platform?: NodeJS.Platform;
	arch?: string;
}

export function productMeasurement(event: ProductMeasurement["event"], options: MeasurementOptions = {}) {
	const receipt = {
		v: 1,
		event,
		day: (options.now ?? new Date()).toISOString().slice(0, 10),
		version: options.version ?? readPancodeVersion(),
		platform: options.platform ?? process.platform,
		arch: options.arch ?? process.arch,
		nonce: randomBytes(16).toString("hex"),
	};
	return isProductMeasurement(receipt) ? receipt : null;
}

export type ProductTransport = (receipt: ProductMeasurement) => void | Promise<void>;

/** Only a local stub supplies a transport. Without one, boot does not even open the consent file. */
export async function recordProductEvent(
	event: ProductMeasurement["event"],
	options: MeasurementOptions & { transport?: ProductTransport } = {},
) {
	const { transport } = options;
	if (!transport) return "no-transport";
	try {
		if (stateRootRemoved() || !getProductAnalyticsStatus().enabled) return "disabled";
		const path = join(pancodeStateDir(), "analytics.json");
		const receipt = withStateFileLockSync(
			path,
			() => {
				const state = readState(path);
				if (!status(state).enabled) return "disabled";
				const next = productMeasurement(event, options);
				if (!next) return "ineligible";
				if (event === "active") {
					if (state.lastActiveDay === next.day) return "duplicate";
					state.lastActiveDay = next.day;
				} else if (event === "install") {
					if (state.installed) return "duplicate";
					state.installed = true;
				} else {
					if (state.lastUpgradeVersion === next.version) return "duplicate";
					state.lastUpgradeVersion = next.version;
				}
				// Claim before handing off. A lost acknowledgement must not cause a second count with a new nonce.
				writeState(path, state);
				return next;
			},
			{ timeoutMs: 50 },
		);
		if (typeof receipt === "string") return receipt;
		await transport(receipt);
		return "sent";
	} catch (error) {
		// Optional measurements cannot change a boot or installation outcome.
		return { error: error instanceof Error ? error.message : String(error) };
	}
}
