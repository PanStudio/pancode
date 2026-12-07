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
	{
		id: "herdr",
		version: "0.9.5",
		summary: "terminal multiplexer with an agent-aware socket API; powers PanCode panes",
		homepage: "https://herdr.dev",
		license: "Apache-2.0",
		binaries: ["herdr"],
		primaryBinary: "herdr",
		// herdr is a required, auto-provisioned dependency: the installer places
		// this pin and a bare `pancode` re-provisions it silently when it is
		// missing or superseded. PanCode's private pane host always runs this
		// vendored copy (`resolveVendoredBinary`), never a PATH herdr.
		minimumVersion: "0.9.5",
		versionArgs: ["--version"],
		downloads: {
			"linux-x64": {
				url: "https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-linux-x86_64",
				sha256: "14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d",
				archive: "raw",
				binaryMembers: { herdr: "" },
				documentMembers: [],
			},
			"linux-arm64": {
				url: "https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-linux-aarch64",
				sha256: "17d7536f2da50859523680ef279dffcac8e4a235f4e46fe8da6c2ec44141897c",
				archive: "raw",
				binaryMembers: { herdr: "" },
				documentMembers: [],
			},
			"darwin-x64": {
				url: "https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-macos-x86_64",
				sha256: "5fb0a908ec7f6745e3e245738b06bfad56c46391c391ab3c0955fbead01f1369",
				archive: "raw",
				binaryMembers: { herdr: "" },
				documentMembers: [],
			},
			"darwin-arm64": {
				url: "https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-macos-aarch64",
				sha256: "fb77c2232a05a8035421382c894392f4174e4e38a18e48af3dd0290157c3a7e2",
				archive: "raw",
				binaryMembers: { herdr: "" },
				documentMembers: [],
			},
			// The Windows asset is a zip: `herdr.exe` plus the ConPTY runtime it
			// loads from `conpty/` beside itself, so those members keep their
			// relative paths.
			"win32-x64": {
				url: "https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-windows-x86_64.zip",
				sha256: "d2c6c9c971c43a0bfdde8c692a9a1a7a45c3e4807cd01ae45662b4734fac1cbf",
				archive: "zip",
				binaryMembers: { herdr: "herdr.exe" },
				documentMembers: [
					"THIRD-PARTY-NOTICES/Microsoft.Windows.Console.ConPTY-LICENSE.txt",
					"THIRD-PARTY-NOTICES/Microsoft.Windows.Console.ConPTY-NOTICE.md",
				],
				runtimeMembers: [
					"conpty/conpty.dll",
					"conpty/herdr-conpty.json",
					"conpty/x64/OpenConsole.exe",
					"conpty/arm64/OpenConsole.exe",
				],
			},
		},
		// The Unix assets are bare executables, so the Apache-2.0 text comes
		// from the repository at the pinned tag.
		documents: [
			{
				name: "LICENSE",
				url: "https://raw.githubusercontent.com/herdrdev/herdr/v0.9.5/LICENSE",
				sha256: "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
			},
		],
	},
	{
		id: "yazi",
		version: "26.9.1",
		summary: "terminal file manager; the file-picker pane preset",
		homepage: "https://yazi-rs.github.io",
		license: "MIT",
		binaries: ["yazi", "ya"],
		primaryBinary: "yazi",
		displayName: "files pane",
		// The files pane runs PanCode's own pinned copy only: an operator's yazi or ya
		// on PATH is never resolved, whatever its version.
		pinnedOnly: true,
		// Stays at the pin. The managed profile PanCode generates (`yazi.toml`,
		// `keymap.toml`, `init.lua`) and the DDS payload shapes a pick comes
		// back in were driven end to end on this release only, and a profile
		// schema mismatch degrades quietly into a file manager that opens and
		// does the wrong thing. Never below 26.8.15 (GHSA-9g7f-j48q-ppp9).
		minimumVersion: "26.9.1",
		versionArgs: ["--version"],
		downloads: {
			"linux-x64": {
				url: "https://github.com/sxyazi/yazi/releases/download/v26.9.1/yazi-x86_64-unknown-linux-gnu.zip",
				sha256: "a02fe91d3304294048c681f010f1100856872a4e98ecf6927328e888d40a6ad2",
				archive: "zip",
				binaryMembers: {
					yazi: "yazi-x86_64-unknown-linux-gnu/yazi",
					ya: "yazi-x86_64-unknown-linux-gnu/ya",
				},
				documentMembers: ["yazi-x86_64-unknown-linux-gnu/LICENSE"],
			},
			"linux-arm64": {
				url: "https://github.com/sxyazi/yazi/releases/download/v26.9.1/yazi-aarch64-unknown-linux-gnu.zip",
				sha256: "02807f08d6b589b65b7516a4e259d83f5995d7a23bb12b3a155141385b370b3a",
				archive: "zip",
				binaryMembers: {
					yazi: "yazi-aarch64-unknown-linux-gnu/yazi",
					ya: "yazi-aarch64-unknown-linux-gnu/ya",
				},
				documentMembers: ["yazi-aarch64-unknown-linux-gnu/LICENSE"],
			},
			"darwin-x64": {
				url: "https://github.com/sxyazi/yazi/releases/download/v26.9.1/yazi-x86_64-apple-darwin.zip",
				sha256: "36e09036fcc446488d876d139a5e303f2443b82cfb6ac7dfcb43892d6fe6fa20",
				archive: "zip",
				binaryMembers: {
					yazi: "yazi-x86_64-apple-darwin/yazi",
					ya: "yazi-x86_64-apple-darwin/ya",
				},
				documentMembers: ["yazi-x86_64-apple-darwin/LICENSE"],
			},
			"darwin-arm64": {
				url: "https://github.com/sxyazi/yazi/releases/download/v26.9.1/yazi-aarch64-apple-darwin.zip",
				sha256: "3921182a21cceb0a505e5dac578e1487d48104caa5f114e9f8adf40b5a7289a9",
				archive: "zip",
				binaryMembers: {
					yazi: "yazi-aarch64-apple-darwin/yazi",
					ya: "yazi-aarch64-apple-darwin/ya",
				},
				documentMembers: ["yazi-aarch64-apple-darwin/LICENSE"],
			},
			// Same shape as the other three: two executables and a LICENSE at
			// known member paths, so the installer needs nothing new to place it.
			"win32-x64": {
				url: "https://github.com/sxyazi/yazi/releases/download/v26.9.1/yazi-x86_64-pc-windows-msvc.zip",
				sha256: "7c033e5f2de6355fd03d865319053fc97db780275974ed17653c057f5d0f8d21",
				archive: "zip",
				binaryMembers: {
					yazi: "yazi-x86_64-pc-windows-msvc/yazi.exe",
					ya: "yazi-x86_64-pc-windows-msvc/ya.exe",
				},
				documentMembers: ["yazi-x86_64-pc-windows-msvc/LICENSE"],
			},
		},
		documents: [],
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

/** Normalize an executable lookup name: lowercase and strip a trailing `.exe` suffix. */
export function normalizeProgramBinaryName(name: string): string {
	const lower = name.toLowerCase();
	return lower.endsWith(".exe") ? lower.slice(0, -4) : lower;
}

/**
 * The row that owns this executable name.
 *
 * Resolution is asked for by binary name (`ya` belongs to yazi), so the lookup
 * has to cover every name an entry installs, not just the tool id. Case-folding
 * and `.exe` stripping apply on Windows, for explicit `.exe` names, and for
 * `pinnedOnly` rows so uppercase aliases on case-sensitive POSIX hosts do not
 * hit unrelated registry rows while Windows-cased lookups for pinned-only tools
 * can never bypass the pin.
 */
export function findPinnedProgramByBinary(
	name: string,
	platform: NodeJS.Platform = process.platform,
): PinnedProgram | null {
	const exact = PINNED_PROGRAMS.find((entry) => entry.binaries.includes(name));
	if (exact !== undefined) return exact;
	const normalized = normalizeProgramBinaryName(name);
	const allowFold = platform === "win32" || /\.exe$/iu.test(name);
	return (
		PINNED_PROGRAMS.find(
			(entry) =>
				(allowFold || entry.pinnedOnly === true) && entry.binaries.some((bin) => bin.toLowerCase() === normalized),
		) ?? null
	);
}
