// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Salted machine fingerprint shared by fleet preflight and worker announce.
 *
 * Reads the OS machine id (systemd/dbus on Linux, IOPlatformUUID on macOS) and
 * hashes it with a PanCode-specific salt so raw host identifiers never leave
 * memory or match other software's records.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { sha256Hex } from "./hash.js";

const RAW_MACHINE_ID = /^[0-9A-Fa-f-]{16,64}$/u;

/** Salted 16-hex-char fingerprint of a raw OS machine id, or null when malformed. */
export function machineFingerprintFromRaw(raw: string): string | null {
	const trimmed = raw.trim();
	if (!RAW_MACHINE_ID.test(trimmed)) return null;
	return sha256Hex(`pancode-machine\0${trimmed.toLowerCase()}`).slice(0, 16);
}

/** Observe this host's salted machine fingerprint synchronously, or null when unavailable. */
export function observeMachineFingerprintSync(): string | null {
	for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
		try {
			const fp = machineFingerprintFromRaw(readFileSync(path, "utf8").split(/\r?\n/u, 1)[0] ?? "");
			if (fp !== null) return fp;
		} catch {
			// File absent or unreadable on this OS; try the next source.
		}
	}
	if (process.platform === "darwin") {
		try {
			const out = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
				encoding: "utf8",
				timeout: 1_000,
				stdio: ["ignore", "pipe", "ignore"],
			});
			const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/u.exec(out);
			if (match?.[1]) return machineFingerprintFromRaw(match[1]);
		} catch {
			// ioreg unavailable or timed out.
		}
	}
	return null;
}
