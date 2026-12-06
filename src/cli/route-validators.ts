// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { presetNames } from "../core/presets.js";
import { readStrictLayeredSettings } from "../core/settings-layers.js";

/**
 * True when an explicit --connection override names a connection that is not in
 * effective settings.connections. Include project overlays just as the runtime
 * resolver does (providers.getConnection), so this mirrors its `connection-not-found`
 * verdict without booting the providers domain. Unreadable/invalid settings
 * fall through (returns false) so the normal boot path surfaces that error
 * instead of a misleading "connection not found".
 */
export function explicitConnectionMissing(connectionId: string): boolean {
	try {
		return !readStrictLayeredSettings(process.cwd()).settings.connections.some(
			(connection) => connection.id === connectionId,
		);
	} catch {
		return false;
	}
}

/** Why `--preset <name>` cannot apply, or null when the layered settings define it. */
export function unknownPresetError(name: string): string | null {
	let names: string[];
	try {
		names = presetNames(readStrictLayeredSettings(process.cwd()).settings);
	} catch {
		// Unreadable settings keep the boot path's own diagnostic.
		return null;
	}
	if (names.includes(name)) return null;
	return `preset '${name}' is not defined; ${names.length > 0 ? `defined: ${names.join(", ")}` : "settings define no presets"}`;
}
