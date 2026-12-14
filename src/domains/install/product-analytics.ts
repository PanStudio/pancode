// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { startedUnderPancodeAgent } from "../../core/agent-environment.js";
import { readPancodeVersion } from "../../core/package-root.js";
import type { ProductMeasurement } from "../../core/product-analytics.js";
import { isMeasurementDay, isProductMeasurement, PRODUCT_RECEIPT_VERSION } from "../../core/product-analytics.js";
import { compareReleaseVersions } from "../../core/release-version.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { readRegularFileSync } from "../../core/state-boundary.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeStateDir, pancodeStatePath, stateRootRemoved } from "../../core/xdg.js";
import { readStateInfo } from "./state.js";

interface ProductTransport {
	readonly destination: string;
	send(receipt: ProductMeasurement): void | Promise<void>;
}

// Keep undefined until a transport meets all three hardening preconditions:
// (1) https:// destination only, (2) hybrid TLS (X25519MLKEM768) verified on the wire,
// and (3) renewed destination-specific consent (including pinning PANCODE_PRODUCT_ANALYTICS=1).
const configuredTransport: ProductTransport | undefined = undefined;

function optIn(transport: ProductTransport | undefined) {
	return {
		consent: "on",
		receiptVersion: PRODUCT_RECEIPT_VERSION,
		destination: transport ? transport.destination : "none",
	} as const;
}

interface AnalyticsState {
	v: 1;
	consent?: "on" | "off";
	receiptVersion?: number;
	destination?: string;
	lastActiveDay?: string;
	lastStartedVersion?: string;
}

function readState(path: string, transport: ProductTransport | undefined): AnalyticsState {
	let state: unknown;
	try {
		state = JSON.parse(readRegularFileSync(path).toString("utf8"));
	} catch (error) {
		// An unreadable or partial choice grants nothing and must not prevent the user from replacing it.
		if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code) return { v: 1 };
		throw error;
	}
	if (!isRecord(state)) return { v: 1 };
	if (state.consent === "off") return { v: 1, consent: "off" };
	if (state.v !== 1) return { v: 1 };
	const choice = optIn(transport);
	const granted =
		state.consent === "on" && state.receiptVersion === choice.receiptVersion && state.destination === choice.destination;
	if (state.consent !== undefined && !granted) return { v: 1 };
	return {
		v: 1,
		...(granted ? choice : {}),
		...(isMeasurementDay(state.lastActiveDay) ? { lastActiveDay: state.lastActiveDay } : {}),
		...(typeof state.lastStartedVersion === "string" ? { lastStartedVersion: state.lastStartedVersion } : {}),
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
	const dnt = process.env.DO_NOT_TRACK;
	if (dnt && dnt !== "0" && dnt !== "false") return "DO_NOT_TRACK";
	if (process.env.CI && process.env.CI !== "false" && process.env.CI !== "0") return "CI";
	if (process.env.PANCODE_BUNDLE?.trim()) return "offline bundle";
	const override = process.env.PANCODE_PRODUCT_ANALYTICS;
	if (override === "0") return "PANCODE_PRODUCT_ANALYTICS=0";
	if (override !== undefined && override !== "1") return "invalid PANCODE_PRODUCT_ANALYTICS";
	return null;
}

function status(state: AnalyticsState) {
	const suppressedBy = suppression();
	const envOverride = state.consent !== "off" && process.env.PANCODE_PRODUCT_ANALYTICS === "1";
	return {
		savedConsent: state.consent ?? "unset",
		enabled: !suppressedBy && (envOverride || state.consent === "on"),
		envOverride,
		suppressedBy,
	};
}

export function getProductAnalyticsStatus(transport: ProductTransport | undefined = configuredTransport) {
	return status(readState(join(pancodeStatePath(), "analytics.json"), transport));
}

export function setProductAnalyticsConsent(
	enabled: boolean,
	transport: ProductTransport | undefined = configuredTransport,
) {
	if (enabled && agentShell())
		throw new Error("Enable product analytics from your own terminal, not a PanCode agent shell.");
	const path = join(pancodeStateDir(), "analytics.json");
	return withStateFileLockSync(path, () => {
		const state: AnalyticsState = enabled
			? { ...readState(path, transport), ...optIn(transport) }
			: { v: 1, consent: "off" };
		writeState(path, state);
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
		v: PRODUCT_RECEIPT_VERSION,
		event,
		day: (options.now ?? new Date()).toISOString().slice(0, 10),
		...(event === "active"
			? {
					version: options.version ?? readPancodeVersion(),
					platform: options.platform ?? process.platform,
					arch: options.arch ?? process.arch,
				}
			: {}),
		nonce: randomBytes(16).toString("hex"),
	};
	return isProductMeasurement(receipt) ? receipt : null;
}

/** Only a local stub supplies a transport. Without one, boot does not even open the consent file. */
export async function recordProductStart(options: MeasurementOptions & { transport?: ProductTransport } = {}) {
	const { transport = configuredTransport } = options;
	if (!transport?.destination || transport.destination === "none") return "no-transport";
	try {
		if (stateRootRemoved() || !getProductAnalyticsStatus(transport).enabled) return "disabled";
		const path = join(pancodeStateDir(), "analytics.json");
		const receipts = withStateFileLockSync(
			path,
			() => {
				const state = readState(path, transport);
				if (!status(state).enabled) return "disabled";
				const at = { ...options, now: options.now ?? new Date() };
				const active = productMeasurement("active", at);
				if (active?.event !== "active") return "ineligible";
				// home.json also advances on post-install and repair, not just when a session starts.
				const previous = state.lastStartedVersion;
				if (state.lastActiveDay === active.day && previous === active.version) return "duplicate";
				let transition: "install" | "upgrade" | null = null;
				if (previous === undefined) {
					const installedAt = readStateInfo()?.installedAt;
					if (
						typeof installedAt === "string" &&
						Number.isFinite(Date.parse(installedAt)) &&
						new Date(installedAt).toISOString().slice(0, 10) === active.day
					)
						transition = "install";
				} else if (compareReleaseVersions(active.version, previous) === 1) transition = "upgrade";
				const change = transition && productMeasurement(transition, at);
				const pending: ProductMeasurement[] = change ? [change] : [];
				if (state.lastActiveDay !== active.day) pending.push(active);
				state.lastStartedVersion = active.version;
				state.lastActiveDay = active.day;
				writeState(path, state);
				return pending;
			},
			{ timeoutMs: 50 },
		);
		if (typeof receipts === "string") return receipts;
		if (!receipts.length) return "duplicate";
		for (const receipt of receipts) {
			if (!getProductAnalyticsStatus(transport).enabled) return "disabled";
			await transport.send(receipt);
		}
		return "sent";
	} catch (error) {
		// Optional measurements cannot change a boot or installation outcome.
		return { error: error instanceof Error ? error.message : String(error) };
	}
}
