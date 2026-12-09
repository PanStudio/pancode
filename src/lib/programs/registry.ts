// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PinnedProgram, ProgramPlatform } from "./types.js";

/**
 * The pinned table.
 *
 * Every checksum here was computed from the asset as downloaded from the URL
 * beside it, not copied from a release note. Where upstream publishes its own
 * checksum file the two were compared and agree; where upstream publishes no
 * checksums, only the platform whose asset was actually fetched and hashed is
 * listed, because a hash nobody verified is worse than a missing platform: it
 * turns an honest "no asset for your platform" into a failed install that
 * looks like tampering.
 *
 * Bumping a version means re-downloading each listed asset and re-computing
 * each hash. The registry-shape contract test refuses an entry that carries a
 * platform without a checksum. A bump also supersedes whatever version the
 * machine already has, and the installer prunes it, so a tool holds exactly one
 * version directory.
 *
 * `minimumVersion` is the floor a copy already on PATH has to clear. A floor
 * moves on evidence and on nothing else: name the older release, say which of
 * its surfaces you exercised and how, and put that in the comment beside the
 * number. A rejection that felt noisy is not evidence. Where no such
 * measurement exists the floor sits at the pin, because a release PanCode was
 * never run against is not something to discover through a failure that reads
 * as a bug in the feature.
 *
 * The cost of a floor lands on an operator whose own copy is a release or two
 * behind, so `describeResolution` in `resolve.ts` is required to name what it
 * found, the floor it missed, and the command that fixes it.
 */
export const PINNED_PROGRAMS: ReadonlyArray<PinnedProgram> = [
	{
		id: "asciinema",
		notice: [
			"asciinema 3.2.1, https://github.com/asciinema/asciinema/tree/v3.2.1",
			"Copyright asciinema contributors. Licensed under GNU GPL version 3 or later; see LICENSE.",
			"PanCode invokes asciinema as a separate program. It is downloaded from upstream only on explicit request, not bundled into PanCode.",
			"The exact v3.2.1 release source accompanies this installation in asciinema-3.2.1-source.tar.gz; see README.md and the source for build instructions and dependency licenses.",
			"Preserve the license and corresponding source when redistributing this program under the GPL.",
		].join("\n"),
		version: "3.2.1",
		summary: "terminal recording and asciicast playback (separate GPL program)",
		homepage: "https://asciinema.org",
		license: "GPL-3.0-or-later",
		binaries: ["asciinema"],
		primaryBinary: "asciinema",
		// 3.2.1 --version and output-only v2 playback exercised; older releases unqualified.
		minimumVersion: "3.2.1",
		versionArgs: ["--version"],
		downloads: {
			"linux-x64": {
				url: "https://github.com/asciinema/asciinema/releases/download/v3.2.1/asciinema-x86_64-unknown-linux-musl",
				sha256: "bec9781bc8f297a9d3d74ff60205599507f2abba1183578b8b2f22be4c999214",
				archive: "raw",
				binaryMembers: { asciinema: "" },
				documentMembers: [],
			},
		},
		// User-level download only; retain upstream license, source and source/build information beside the program.
		documents: [
			{
				name: "LICENSE",
				url: "https://raw.githubusercontent.com/asciinema/asciinema/v3.2.1/LICENSE",
				sha256: "8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903",
			},
			{
				name: "README.md",
				url: "https://raw.githubusercontent.com/asciinema/asciinema/v3.2.1/README.md",
				sha256: "8aeeace7213099fd6ad80f717dbe5ff82f9c2a375b9de054f4808e11bfa949eb",
			},
			{
				name: "asciinema-3.2.1-source.tar.gz",
				url: "https://codeload.github.com/asciinema/asciinema/tar.gz/refs/tags/v3.2.1",
				sha256: "e7e49a09c664a76afc5bc25ca09871eb090bfbe68a2ddbc72750d3cb215d36f1",
			},
		],
	},
];

/** The registry's platform key for the running process, or null when unmapped. */
export function currentProgramPlatform(): ProgramPlatform | null {
	const platform = process.platform;
	const arch = process.arch;
	if (platform === "linux") {
		if (arch === "x64") return "linux-x64";
		if (arch === "arm64") return "linux-arm64";
		return null;
	}
	if (platform === "darwin") {
		if (arch === "x64") return "darwin-x64";
		if (arch === "arm64") return "darwin-arm64";
		return null;
	}
	if (platform === "win32" && arch === "x64") return "win32-x64";
	return null;
}

/** The row with this id. */
export function findPinnedProgram(id: string): PinnedProgram | null {
	return PINNED_PROGRAMS.find((entry) => entry.id === id) ?? null;
}

/** The row that owns this executable name, so resolution covers every name an entry installs, not just the tool id. */
export function findPinnedProgramByBinary(name: string): PinnedProgram | null {
	return PINNED_PROGRAMS.find((entry) => entry.binaries.includes(name)) ?? null;
}
