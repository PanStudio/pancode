// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync } from "node:fs";

const OS_RELEASE_PATH = "/etc/os-release";

function stripOsReleaseQuotes(value: string): string {
	const trimmed = value.trim();
	if (
		trimmed.length >= 2 &&
		((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
	) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function osReleaseTokens(content: string): string[] {
	let id = "";
	let idLike = "";
	for (const rawLine of content.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (line.length === 0 || line.startsWith("#")) continue;
		if (line.startsWith("ID=")) id = stripOsReleaseQuotes(line.slice("ID=".length)).toLowerCase();
		else if (line.startsWith("ID_LIKE=")) idLike = stripOsReleaseQuotes(line.slice("ID_LIKE=".length)).toLowerCase();
	}
	return [id, ...idLike.split(/\s+/u)].filter((token) => token.length > 0);
}

function baseInstallCommand(pkg: string, tokens: readonly string[]): string | null {
	for (const token of tokens) {
		if (token === "debian" || token === "ubuntu") return `apt-get install -y ${pkg}`;
		if (
			token === "fedora" ||
			token === "rhel" ||
			token === "centos" ||
			token === "rocky" ||
			token === "almalinux" ||
			token === "ol"
		) {
			return `dnf install -y ${pkg}`;
		}
		if (token === "arch" || token === "archlinux") return `pacman -S --needed ${pkg}`;
		if (token === "opensuse" || token.startsWith("opensuse-") || token === "suse" || token === "sles") {
			return `zypper install -y ${pkg}`;
		}
		if (token === "alpine") return `apk add ${pkg}`;
	}
	return null;
}

/**
 * Package-install command for `pkg` on this Linux host, inferred from `/etc/os-release` `ID` and `ID_LIKE`.
 * Drops `sudo ` when running as root; falls back to generic package-manager advice when the distro is unknown
 * or `/etc/os-release` cannot be read.
 */
export function linuxInstallCommand(pkg: string, osRelease?: string, uid: number = process.getuid?.() ?? -1): string {
	let content = osRelease;
	if (content === undefined) {
		try {
			content = readFileSync(OS_RELEASE_PATH, "utf8");
		} catch {
			// /etc/os-release is absent on non-Linux hosts and some minimal containers; fall back to generic advice.
			return `your package manager's install for ${pkg}`;
		}
	}
	const command = baseInstallCommand(pkg, osReleaseTokens(content));
	if (command === null) return `your package manager's install for ${pkg}`;
	return uid === 0 ? command : `sudo ${command}`;
}
