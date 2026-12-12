// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { relaunchPancodeProcessEnv, startedUnderPancodeAgent } from "../../core/agent-environment.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { readPancodeVersion } from "../../core/package-root.js";
import type { ProductMeasurement } from "../../core/product-analytics.js";
import { isProductMeasurement } from "../../core/product-analytics.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { withStateFileLock, withStateFileLockSync } from "../../core/state-file-lock.js";
import { pancodeStateDir, pancodeStatePath, stateRootRemoved } from "../../core/xdg.js";

export type ProductAnalyticsSavedConsent = "unset" | "on" | "off";

export type ProductAnalyticsSuppression =
	| "do-not-track"
	| "ci"
	| "offline"
	| "agent-shell"
	| "env-disabled"
	| "env-invalid";

export type ProductAnalyticsTransport = (measurement: ProductMeasurement) => void | Promise<void>;

export interface ProductAnalyticsOptions {
	stateDir?: string;
	env?: NodeJS.ProcessEnv;
	offline?: boolean;
	now?: Date;
	version?: string;
	platform?: NodeJS.Platform;
	arch?: string;
	transport?: ProductAnalyticsTransport;
}

export interface ProductAnalyticsStatus {
	enabled: boolean;
	savedConsent: ProductAnalyticsSavedConsent;
	source: "unset" | "file" | "env" | "suppressed";
	envOverride: "on" | "off" | "invalid" | null;
	suppressedBy: ProductAnalyticsSuppression | null;
	transportConfigured: boolean;
	filePath: string;
}

export interface ProductAnalyticsRecordResult {
	status: "sent" | "disabled" | "suppressed" | "no-transport" | "duplicate" | "ineligible" | "failed";
	measurement?: ProductMeasurement;
	suppressedBy?: ProductAnalyticsSuppression;
}

interface AnalyticsState {
	consent?: "on" | "off";
	lastActiveDay?: string;
	sentInstallVersion?: string;
	lastUpgradeVersion?: string;
}

interface MeasurementBase {
	v: 1;
	event: ProductMeasurement["event"];
	day: string;
	version: string;
	platform: ProductMeasurement["platform"];
	arch: ProductMeasurement["arch"];
}

const UTC_DAY_RE = /^\d{4}-\d{2}-\d{2}$/u;
const ZERO_NONCE = "00000000000000000000000000000000";

function analyticsFilePath(stateDir: string): string {
	return join(stateDir, "analytics.json");
}

function isDoNotTrack(env: NodeJS.ProcessEnv): boolean {
	const raw = env.DO_NOT_TRACK?.trim().toLowerCase();
	return raw !== undefined && raw.length > 0 && raw !== "0" && raw !== "false";
}

function isCiEnv(env: NodeJS.ProcessEnv): boolean {
	const raw = env.CI?.trim().toLowerCase();
	return raw !== undefined && raw.length > 0 && raw !== "0" && raw !== "false";
}

function isAgentShell(env: NodeJS.ProcessEnv | undefined): boolean {
	if (env === undefined || env === process.env) {
		if (startedUnderPancodeAgent()) return true;
		return Boolean(relaunchPancodeProcessEnv(process.env).AI_AGENT?.trim());
	}
	return Boolean(env.AI_AGENT?.trim());
}

function parseProductAnalyticsEnv(env: NodeJS.ProcessEnv): "on" | "off" | "invalid" | null {
	const raw = env.PANCODE_PRODUCT_ANALYTICS;
	if (raw === undefined) return null;
	const trimmed = raw.trim();
	if (trimmed === "1") return "on";
	if (trimmed === "0") return "off";
	return "invalid";
}

function readAnalyticsState(filePath: string): AnalyticsState {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		// Absent, unreadable or corrupt state fails closed as unset with no dedup markers.
		return {};
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
	const raw = parsed as Record<string, unknown>;
	const consent = raw.consent === "on" || raw.consent === "off" ? raw.consent : undefined;
	const lastActiveDay =
		typeof raw.lastActiveDay === "string" && UTC_DAY_RE.test(raw.lastActiveDay) ? raw.lastActiveDay : undefined;
	const sentInstallVersion =
		typeof raw.sentInstallVersion === "string" && raw.sentInstallVersion.length > 0 ? raw.sentInstallVersion : undefined;
	const lastUpgradeVersion =
		typeof raw.lastUpgradeVersion === "string" && raw.lastUpgradeVersion.length > 0 ? raw.lastUpgradeVersion : undefined;
	return {
		...(consent !== undefined ? { consent } : {}),
		...(lastActiveDay !== undefined ? { lastActiveDay } : {}),
		...(sentInstallVersion !== undefined ? { sentInstallVersion } : {}),
		...(lastUpgradeVersion !== undefined ? { lastUpgradeVersion } : {}),
	};
}

function writeAnalyticsState(filePath: string, state: AnalyticsState): void {
	const payload = {
		v: 1,
		...(state.consent !== undefined ? { consent: state.consent } : {}),
		...(state.lastActiveDay !== undefined ? { lastActiveDay: state.lastActiveDay } : {}),
		...(state.sentInstallVersion !== undefined ? { sentInstallVersion: state.sentInstallVersion } : {}),
		...(state.lastUpgradeVersion !== undefined ? { lastUpgradeVersion: state.lastUpgradeVersion } : {}),
	};
	safeResourceWrite(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
	if (process.platform !== "win32") chmodSync(filePath, 0o600);
}

function utcDayString(now: Date): string | null {
	if (!Number.isFinite(now.getTime())) return null;
	return now.toISOString().slice(0, 10);
}

function resolveMeasurementBase(
	event: ProductMeasurement["event"],
	options: Pick<ProductAnalyticsOptions, "now" | "version" | "platform" | "arch">,
): MeasurementBase | null {
	const day = utcDayString(options.now ?? new Date());
	if (day === null) return null;
	const version = options.version ?? readPancodeVersion();
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	if (platform !== "linux" && platform !== "darwin" && platform !== "win32") return null;
	if (arch !== "x64" && arch !== "arm64") return null;
	const probe: ProductMeasurement = {
		v: 1,
		event,
		day,
		version,
		platform,
		arch,
		nonce: ZERO_NONCE,
	};
	if (!isProductMeasurement(probe)) return null;
	return { v: 1, event, day, version, platform, arch };
}

function isDuplicateEvent(state: AnalyticsState, base: MeasurementBase): boolean {
	if (base.event === "active") return state.lastActiveDay === base.day;
	if (base.event === "install") return state.sentInstallVersion !== undefined;
	return state.lastUpgradeVersion === base.version;
}

function markEventSent(state: AnalyticsState, base: MeasurementBase): AnalyticsState {
	if (base.event === "active") return { ...state, lastActiveDay: base.day };
	if (base.event === "install") return { ...state, sentInstallVersion: base.version };
	return { ...state, lastUpgradeVersion: base.version };
}

export function getProductAnalyticsStatus(
	options: Pick<ProductAnalyticsOptions, "stateDir" | "env" | "offline" | "transport"> = {},
): ProductAnalyticsStatus {
	const env = options.env ?? process.env;
	const stateDir = options.stateDir ?? pancodeStatePath();
	const filePath = analyticsFilePath(stateDir);
	const savedConsent: ProductAnalyticsSavedConsent = readAnalyticsState(filePath).consent ?? "unset";
	const envOverride = parseProductAnalyticsEnv(env);
	const transportConfigured = options.transport !== undefined;

	const hardSuppression: ProductAnalyticsSuppression | null =
		options.offline === true
			? "offline"
			: isDoNotTrack(env)
				? "do-not-track"
				: isCiEnv(env)
					? "ci"
					: isAgentShell(options.env)
						? "agent-shell"
						: null;

	const suppressedBy: ProductAnalyticsSuppression | null =
		hardSuppression ?? (envOverride === "off" ? "env-disabled" : envOverride === "invalid" ? "env-invalid" : null);

	if (suppressedBy !== null) {
		return {
			enabled: false,
			savedConsent,
			source: "suppressed",
			envOverride,
			suppressedBy,
			transportConfigured,
			filePath,
		};
	}
	if (envOverride === "on") {
		return {
			enabled: true,
			savedConsent,
			source: "env",
			envOverride,
			suppressedBy: null,
			transportConfigured,
			filePath,
		};
	}
	if (savedConsent === "on") {
		return {
			enabled: true,
			savedConsent,
			source: "file",
			envOverride,
			suppressedBy: null,
			transportConfigured,
			filePath,
		};
	}
	return {
		enabled: false,
		savedConsent,
		source: savedConsent === "off" ? "file" : "unset",
		envOverride,
		suppressedBy: null,
		transportConfigured,
		filePath,
	};
}

export function setProductAnalyticsConsent(
	enabled: boolean,
	options: Pick<ProductAnalyticsOptions, "stateDir" | "env" | "offline" | "transport"> = {},
): ProductAnalyticsStatus {
	const stateDir = options.stateDir ?? pancodeStateDir();
	if (options.stateDir !== undefined && !existsSync(stateDir)) makeDirectorySync(stateDir, 0o700);
	const filePath = analyticsFilePath(stateDir);
	withStateFileLockSync(filePath, () => {
		const current = readAnalyticsState(filePath);
		writeAnalyticsState(filePath, {
			...current,
			consent: enabled ? "on" : "off",
		});
	});
	return getProductAnalyticsStatus({
		stateDir,
		...(options.env !== undefined ? { env: options.env } : {}),
		...(options.offline !== undefined ? { offline: options.offline } : {}),
		...(options.transport !== undefined ? { transport: options.transport } : {}),
	});
}

export function previewActiveProductMeasurement(
	options: Pick<ProductAnalyticsOptions, "now" | "version" | "platform" | "arch"> = {},
): ProductMeasurement | null {
	const base = resolveMeasurementBase("active", options);
	if (base === null) return null;
	const measurement: ProductMeasurement = {
		...base,
		nonce: randomBytes(16).toString("hex"),
	};
	return isProductMeasurement(measurement) ? measurement : null;
}

export async function recordProductEvent(
	event: ProductMeasurement["event"],
	options: ProductAnalyticsOptions = {},
): Promise<ProductAnalyticsRecordResult> {
	const status = getProductAnalyticsStatus({
		...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
		...(options.env !== undefined ? { env: options.env } : {}),
		...(options.offline !== undefined ? { offline: options.offline } : {}),
		...(options.transport !== undefined ? { transport: options.transport } : {}),
	});
	if (status.suppressedBy !== null) return { status: "suppressed", suppressedBy: status.suppressedBy };
	if (!status.enabled) return { status: "disabled" };
	// Production has no live transport; short-circuit before minting a nonce, locking, queueing, or marking sent.
	const transport = options.transport;
	if (transport === undefined) return { status: "no-transport" };

	const base = resolveMeasurementBase(event, {
		...(options.now !== undefined ? { now: options.now } : {}),
		...(options.version !== undefined ? { version: options.version } : {}),
		...(options.platform !== undefined ? { platform: options.platform } : {}),
		...(options.arch !== undefined ? { arch: options.arch } : {}),
	});
	if (base === null) return { status: "ineligible" };

	const usingDefaultStateRoot = options.stateDir === undefined;
	if (usingDefaultStateRoot && stateRootRemoved()) return { status: "failed" };

	const filePath = status.filePath;
	if (isDuplicateEvent(readAnalyticsState(filePath), base)) return { status: "duplicate" };

	const stateDir = options.stateDir ?? pancodeStateDir();
	if (options.stateDir !== undefined && !existsSync(stateDir)) makeDirectorySync(stateDir, 0o700);

	try {
		return await withStateFileLock(
			filePath,
			async () => {
				if (usingDefaultStateRoot && stateRootRemoved()) return { status: "failed" };
				const current = readAnalyticsState(filePath);
				if (isDuplicateEvent(current, base)) return { status: "duplicate" };
				const measurement: ProductMeasurement = {
					...base,
					nonce: randomBytes(16).toString("hex"),
				};
				if (!isProductMeasurement(measurement)) return { status: "ineligible" };
				try {
					await transport(measurement);
				} catch {
					// A failed transport never marks the receipt sent and never breaks callers.
					return { status: "failed" };
				}
				if (usingDefaultStateRoot && stateRootRemoved()) return { status: "failed" };
				writeAnalyticsState(filePath, markEventSent(current, base));
				return { status: "sent", measurement };
			},
			{ timeoutMs: 500 },
		);
	} catch {
		// Lock or filesystem failure must never interfere with session boot or upgrade.
		return { status: "failed" };
	}
}
