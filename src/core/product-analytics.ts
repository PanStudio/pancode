// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

// The standalone collector runs this same file with Node's type stripping.
export interface ProductMeasurement {
	v: 1;
	event: "install" | "upgrade" | "active";
	day: string;
	version: string;
	platform: "linux" | "darwin" | "win32";
	arch: "x64" | "arm64";
	/** Independent random bytes per receipt, reused only to retry that receipt. */
	nonce: string;
}

const RELEASE = /^(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})(?:-rc\.(?:0|[1-9]\d{0,4}))?$/u;

export function isMeasurementDay(day: unknown): day is string {
	return (
		typeof day === "string" &&
		/^\d{4}-\d{2}-\d{2}$/u.test(day) &&
		Number.isFinite(Date.parse(day)) &&
		new Date(day).toISOString().slice(0, 10) === day
	);
}

/** Only the closed wire shape is eligible to leave the client or enter the collector. */
export function isProductMeasurement(value: unknown): value is ProductMeasurement {
	if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).length !== 7)
		return false;
	const record = value as Record<string, unknown>;
	const { v, event, day, version, platform, arch, nonce } = record;
	return (
		v === 1 &&
		(event === "install" || event === "upgrade" || event === "active") &&
		isMeasurementDay(day) &&
		typeof version === "string" &&
		RELEASE.test(version) &&
		(platform === "linux" || platform === "darwin" || platform === "win32") &&
		(arch === "x64" || arch === "arm64") &&
		typeof nonce === "string" &&
		/^[a-f0-9]{32}$/u.test(nonce)
	);
}
